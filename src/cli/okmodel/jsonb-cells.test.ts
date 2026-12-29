/**
 * The 0.24 JSONB cell rewrite, run the way an app runs it: `okm generate init`, apply on a
 * fresh database, rows as 0.24 left them, `oke db generate --jsonb-cells`, apply.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "okmodel/pg/bun";

import { createEngineState } from "../../engine-state/index.ts";
import {
  isolatedPostgres,
  OKE_TEST_POSTGRES_URL,
  okeTestSchema,
} from "../../tables/test-helpers.ts";
import { runDb } from "../db.ts";
import { writeJsonbCellsMigration } from "./jsonb-cells.ts";
import { okModelApp, type OkModelFixture } from "./test-helpers.ts";

const PG_URL = (await isolatedPostgres())?.url;

/** Roles are cluster-wide: names of this run only, dropped with its database. */
const RUN = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
const ROLES = {
  migration: `oke_jc_mig_${RUN}`,
  app: `oke_jc_app_${RUN}`,
  reporting: `oke_jc_view_${RUN}`,
};

const apps: OkModelFixture[] = [];
afterAll(async () => {
  for (const app of apps) await app.cleanup();
  if (PG_URL === undefined) return;
  // `isolatedPostgres` has dropped the database by now, and with it what the roles owned.
  const admin = new Bun.SQL(OKE_TEST_POSTGRES_URL!, { max: 1 });
  try {
    for (const role of Object.values(ROLES)) await admin.unsafe(`DROP ROLE IF EXISTS "${role}"`);
  } finally {
    await admin.close();
  }
});

/** The URL of the database `url` names, as one of the app's roles. */
function as(url: string, role: string): string {
  const out = new URL(url);
  out.username = role;
  out.password = `pw${RUN}`;
  return out.toString();
}

/** Run `statement` (its `%I` is the database's name) as the login `url` names. */
async function onDatabase(url: string, statement: string): Promise<void> {
  const admin = new Bun.SQL(url, { max: 1 });
  try {
    await admin.unsafe(
      `DO $grant$ BEGIN EXECUTE format('${statement}', current_database()); END $grant$`,
    );
  } finally {
    await admin.close();
  }
}

/** A scaffolded app whose schema is the engine tables. */
async function engineApp(url: string): Promise<OkModelFixture> {
  const app = await okModelApp({
    config: `database: ${JSON.stringify(url)}, migrations: "./db/migrations",
  roles: { migration: { name: "${ROLES.migration}", env: "MIGRATE_DATABASE_URL" }, app: { name: "${ROLES.app}", env: "DATABASE_URL" }, reporting: { name: "${ROLES.reporting}", env: "VIEWER_DATABASE_URL" } },`,
  });
  apps.push(app);
  const tables = new URL("../../tables/index.ts", import.meta.url).pathname;
  await app.schema(`import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { okeTables } from ${JSON.stringify(tables)};
export default schema({ tables: [...okeTables], tenancy: columnTenancy({ key: "tenantId", type: "text" }) });
`);
  return app;
}

/** Run `okm` in the app. */
async function okm(app: OkModelFixture, ...args: string[]): Promise<void> {
  const bin = new URL("../../../node_modules/okmodel/dist/okm.js", import.meta.url).pathname;
  const url = PG_URL ?? "postgres://unused@localhost/unused";
  const child = Bun.spawn([process.execPath, bin, ...args], {
    cwd: app.root,
    env: {
      ...process.env,
      ADMIN_URL: url,
      MIGRATE_DATABASE_URL: as(url, ROLES.migration),
      DATABASE_URL: as(url, ROLES.app),
      VIEWER_DATABASE_URL: as(url, ROLES.reporting),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(child.stdout).text();
  const err = await new Response(child.stderr).text();
  if ((await child.exited) !== 0) throw new Error(`okm ${args.join(" ")}: ${out}${err}`);
}

describe("oke db generate --jsonb-cells", () => {
  test("refuses an app with no migration yet, and writes nothing", async () => {
    const app = await engineApp("postgres://unused@localhost/unused");
    const result = await writeJsonbCellsMigration(app.root);
    expect(result).toEqual({
      ok: false,
      message: "no migration yet: a new database has no 0.24 cells to rewrite",
    });
  });

  test("writes the SQL beside a copy of the head snapshot, once", async () => {
    const app = await engineApp("postgres://unused@localhost/unused");
    await okm(app, "generate", "init");
    const dir = join(app.root, "db/migrations");
    const out: string[] = [];
    const run = () =>
      runDb("generate", {
        cwd: app.root,
        write: (text) => void out.push(text),
        okmodel: { jsonbCells: true },
      });

    expect(await run()).toBe(0);
    expect((await readdir(dir)).sort()).toEqual([
      "0001_init.catalog.json",
      "0001_init.sql",
      "0002_oke_jsonb_cells.catalog.json",
      "0002_oke_jsonb_cells.sql",
    ]);
    expect(await Bun.file(join(dir, "0002_oke_jsonb_cells.catalog.json")).text()).toBe(
      await Bun.file(join(dir, "0001_init.catalog.json")).text(),
    );
    const sql = await Bun.file(join(dir, "0002_oke_jsonb_cells.sql")).text();
    expect(sql).toContain(`update "oke"."oke_kv" set "value"`);
    expect(sql).toContain(`update "oke"."oke_runs" set "payload"`);

    expect(await run()).not.toBe(0);
    expect(out.join("")).toContain("already written: 0002_oke_jsonb_cells.sql");
  }, 30_000);

  test.skipIf(PG_URL === undefined)(
    "rewrites 0.24 cells that the engine then reads as values",
    async () => {
      const app = await engineApp(PG_URL!);
      await okm(app, "generate", "init");
      await okm(app, "roles", "apply", "--admin-env", "ADMIN_URL", "--transfer-schema-ownership");
      // The generated `create schema if not exists` needs it; `okm roles apply` does not grant it.
      await onDatabase(PG_URL!, `GRANT CREATE ON DATABASE %I TO "${ROLES.migration}"`);
      await okm(app, "migrate", "apply");

      const admin = new Bun.SQL(PG_URL!, { max: 1 });
      const client = connect(PG_URL!, { schema: okeTestSchema() });
      try {
        // The 0.24 statements: `CAST($n AS JSONB)` of JSON text, which stores a string.
        const kv = async (key: string, value: unknown) =>
          admin.unsafe(
            `INSERT INTO oke.oke_kv (namespace, key, value, updated_at) VALUES ('ns', $1, CAST($2 AS JSONB), 0)`,
            [key, JSON.stringify(value)],
          );
        await kv("obj", { a: 1, nested: [1, "x", null] });
        await kv("str", "text");
        await kv("num", "5");
        await kv("nil", null);
        const event = { id: "e1", flow: "f", durationMs: 12 };
        await admin.unsafe(`INSERT INTO oke.oke_runs (id, payload) VALUES ('e1', $1::jsonb)`, [
          JSON.stringify(event),
        ]);
        const types = async () =>
          (
            await admin.unsafe(
              `SELECT jsonb_typeof(value) AS type FROM oke.oke_kv UNION ALL SELECT jsonb_typeof(payload) FROM oke.oke_runs`,
            )
          ).map((row: { type: string }) => row.type);
        expect(await types()).toEqual(["string", "string", "string", "string", "string"]);

        expect((await writeJsonbCellsMigration(app.root)).ok).toBe(true);
        await okm(app, "migrate", "apply");
        expect((await types()).sort()).toEqual(["null", "object", "object", "string", "string"]);

        const state = createEngineState(client);
        const ns = await state.kv("ns", () => 1);
        expect(await ns.get("obj")).toEqual({ a: 1, nested: [1, "x", null] });
        expect(await ns.get("str")).toBe("text");
        expect(await ns.get("num")).toBe("5");
        expect(await ns.get("nil")).toBeNull();
        expect(await state.runs().all()).toEqual([event as never]);

        // The history records it: a second apply leaves a string value alone.
        await okm(app, "migrate", "apply");
        expect(await ns.get("num")).toBe("5");
        await okm(app, "check");
      } finally {
        await client.close();
        await admin.close();
      }
    },
    60_000,
  );
});
