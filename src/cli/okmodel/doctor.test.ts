/**
 * `oke doctor` on OKModel: a real PostgreSQL (`OKE_TEST_POSTGRES_URL`) for the
 * healthy, drifted, and too-old-server cases; an injected probe for the rest.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { runDoctor } from "../doctor.ts";
import { executeOkModelDb } from "./db.ts";
import { okModelDoctor, type ServerProbe } from "./doctor.ts";
import { finishes, leaks, notesSchema, okModelApp, type OkModelFixture } from "./test-helpers.ts";

const available = OKE_TEST_POSTGRES_URL !== undefined;
const db = await isolatedPostgres();
const url = db?.url ?? "";

let savedUrl: string | undefined;
const apps: OkModelFixture[] = [];
beforeAll(() => {
  savedUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
});
afterAll(() => {
  if (savedUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedUrl;
});
afterEach(async () => {
  for (const app of apps.splice(0)) await app.cleanup();
});

async function app(databaseUrl: string | undefined = url): Promise<OkModelFixture> {
  const fixture = await okModelApp();
  apps.push(fixture);
  if (databaseUrl !== undefined) await fixture.envLocal(databaseUrl);
  return fixture;
}

/** `oke doctor` with every unrelated probe off. */
async function doctor(root: string, extra: Parameters<typeof runDoctor>[0] = {}) {
  let out = "";
  const result = await runDoctor({
    cwd: root,
    configEnv: "dev",
    ports: [],
    secrets: [],
    currentSchemaFingerprint: null,
    expectedSchemaFingerprint: undefined,
    env: () => undefined,
    // These cases are about OKModel's checks; the fixture's URL is the admin login of a throwaway
    // database, so the role report is answered as the app login (the report has its own tests).
    loginProbe: async () => ({
      name: "oke_app",
      superuser: false,
      bypassRls: false,
      ownsTables: false,
      canCreate: false,
    }),
    write: (t) => (out += t),
    writeErr: () => {},
    ...extra,
  });
  return { ...result, out };
}

const codes = (findings: readonly { code: string; severity: string }[], severity = "error") =>
  findings.filter((f) => f.severity === severity).map((f) => f.code);

describe.skipIf(!available)("oke doctor on OKModel (real PostgreSQL)", () => {
  test("a healthy database: reachable, server and extensions fine, no drift", async () => {
    const fixture = await app();
    const common = { cwd: fixture.root, env: "dev" as const, write: () => {} };
    expect((await executeOkModelDb("generate", { ...common, name: "init" })).ok).toBe(true);
    expect((await executeOkModelDb("migrate", common)).ok).toBe(true);

    const { code, findings, out } = await doctor(fixture.root);
    expect(codes(findings)).toEqual([]);
    expect(code).toBe(0);
    expect(out).toMatch(/okmodel \(target default\): PostgreSQL \d+ · schema needs 15 or later/);
    expect(leaks(out, url)).toEqual([]);

    const json = await doctor(fixture.root, { json: true });
    const report = JSON.parse(json.out) as { okmodel: Record<string, unknown> };
    expect(report.okmodel).toMatchObject({ target: "default", minPostgres: 15, extensions: [] });
    expect(typeof report.okmodel.serverVersion).toBe("number");
    expect(leaks(json.out, url)).toEqual([]);
  });

  test("a drifted database: OKModel's own comparison reports it", async () => {
    const fixture = await app();
    const common = { cwd: fixture.root, env: "dev" as const, write: () => {} };
    await executeOkModelDb("generate", { ...common, name: "init" });
    await executeOkModelDb("migrate", common);
    const sql = new Bun.SQL(url, { max: 1 });
    await sql.unsafe('alter table notes add column "byHand" text');
    await sql.close();

    const { code, findings, out } = await doctor(fixture.root);
    expect(code).toBe(2);
    expect(codes(findings)).toEqual(["db_drift"]);
    expect(findings.find((f) => f.code === "db_drift")?.message).toContain("OKM1520");
    expect(findings.find((f) => f.code === "db_drift")?.message).toContain("oke db push");
    expect(leaks(out, url)).toEqual([]);
  });

  test("a server older than the schema's floor", async () => {
    const sql = new Bun.SQL(url, { max: 1 });
    const [row] = (await sql.unsafe("select current_setting('server_version_num')::int as v")) as {
      v: number;
    }[];
    await sql.close();
    const major = Math.floor((row?.v ?? 0) / 10_000);
    if (major >= 18) return; // the floor below is 18: nothing older to meet on this server

    const fixture = await app();
    await fixture.schema(`import { schema, sql, table, t } from "okmodel/pg";
const events = table("events", { id: t.id().default(sql\`uuidv7()\`), name: t.text() });
export const appSchema = schema({ tables: [events] });
`);
    const { code, findings, out } = await doctor(fixture.root);
    expect(code).toBe(2);
    expect(codes(findings)).toEqual(["pg_version"]);
    expect(findings.find((f) => f.code === "pg_version")?.message).toContain(
      `PostgreSQL ${String(major)} is older than 18`,
    );
    expect(out).toContain(`PostgreSQL ${String(major)} · schema needs 18 or later`);
    expect(leaks(out, url)).toEqual([]);
  });
});

describe("oke doctor on OKModel (injected server)", () => {
  const server =
    (extensions: string[], versionNum = 160_004): ServerProbe =>
    async () => ({ versionNum, extensions: new Set(extensions) });

  /** An app whose schema module is replaced by canned facts, so no child runs. */
  async function fakeFacts(
    extensions: { name: string; reason: string }[] = [],
    databaseUrl = "postgres://app:hunter2-hunter2@127.0.0.1:1/x",
  ) {
    const fixture = await app(databaseUrl);
    const facts = {
      version: 2 as const,
      generatedAt: "",
      source: { path: "db/schema.ts", export: "appSchema" },
      catalogHash: "h",
      minPostgres: 15,
      extensions,
      tables: [],
    };
    return {
      fixture,
      refresh: async () => ({
        ok: true as const,
        facts,
        path: "",
        written: false,
        superseded: false,
      }),
    };
  }
  const okCheck = finishes(async () => ({
    exit: 0,
    stdout: JSON.stringify({
      schema: "okm.cli/1",
      command: "check",
      okmVersion: "x",
      ok: true,
      exit: 0,
      data: { status: "ok" },
      errors: [],
      warnings: [],
    }),
    stderr: "",
  }));

  test("a legacy app has no OKModel checks", async () => {
    const result = await okModelDoctor({ cwd: "/nonexistent-app", env: "dev" });
    expect(result).toBeUndefined();
  });

  test("an extension the server neither has nor can install is an error", async () => {
    const { fixture, refresh } = await fakeFacts([{ name: "citext", reason: "column type" }]);
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "dev",
      refresh,
      probe: server(["plpgsql"]),
      spawn: okCheck,
    });
    expect(codes(result!.findings)).toEqual(["pg_extension"]);
    expect(result!.findings.find((f) => f.code === "pg_extension")?.message).toContain("citext");
  });

  test("an extension the server can install passes", async () => {
    const { fixture, refresh } = await fakeFacts([{ name: "citext", reason: "column type" }]);
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "dev",
      refresh,
      probe: server(["plpgsql", "citext"]),
      spawn: okCheck,
    });
    expect(codes(result!.findings)).toEqual([]);
    expect(result!.summary).toMatchObject({
      serverVersion: 16,
      minPostgres: 15,
      target: "default",
    });
  });

  test("an unreachable server names the error code, never the URL", async () => {
    const { fixture, refresh } = await fakeFacts();
    const probe: ServerProbe = async () => {
      throw Object.assign(
        new Error("connect failed postgres://app:hunter2-hunter2@127.0.0.1:1/x"),
        { code: "ERR_POSTGRES_CONNECTION_REFUSED" },
      );
    };
    const result = await okModelDoctor({ cwd: fixture.root, env: "dev", refresh, probe });
    expect(codes(result!.findings)).toEqual(["db_unreachable"]);
    const text = JSON.stringify(result);
    expect(text).toContain("ERR_POSTGRES_CONNECTION_REFUSED");
    expect(leaks(text, "postgres://app:hunter2-hunter2@127.0.0.1:1/x")).toEqual([]);
  });

  test("a URL with an sslmode OKModel refuses names the mode and the accepted ones, never the URL", async () => {
    for (const mode of ["prefer", "allow", "no-verify"]) {
      const refused = `postgres://app:hunter2-hunter2@127.0.0.1:1/x?sslmode=${mode}`;
      const { fixture, refresh } = await fakeFacts([], refused);
      let probed = false;
      const probe: ServerProbe = async (url) => {
        probed = true;
        return server([])(url);
      };
      const result = await okModelDoctor({ cwd: fixture.root, env: "dev", refresh, probe });
      expect(codes(result!.findings)).toEqual(["db_sslmode"]);
      const message = result!.findings.find((f) => f.code === "db_sslmode")!.message;
      expect(message).toContain(`sslmode=${mode}`);
      expect(message).toContain("sslmode=disable, require, verify-ca, verify-full");
      expect(probed).toBe(false);
      expect(leaks(JSON.stringify(result), refused)).toEqual([]);
    }
  });

  test("an accepted sslmode is no finding, and a mode it does not know is not echoed", async () => {
    const good = await fakeFacts([], "postgres://app:b@127.0.0.1:1/x?sslmode=verify-full");
    const accepted = await okModelDoctor({
      cwd: good.fixture.root,
      env: "dev",
      refresh: good.refresh,
      probe: server([]),
      spawn: okCheck,
    });
    expect(codes(accepted!.findings)).toEqual([]);

    const odd = await fakeFacts([], "postgres://app:b@127.0.0.1:1/x?sslmode=s3cr3t-looking");
    const unknown = await okModelDoctor({
      cwd: odd.fixture.root,
      env: "dev",
      refresh: odd.refresh,
      probe: server([]),
    });
    expect(codes(unknown!.findings)).toEqual(["db_sslmode"]);
    expect(unknown!.findings.find((f) => f.code === "db_sslmode")!.message).not.toContain(
      "s3cr3t-looking",
    );
  });

  test("a pooled URL warns off bun, names the kind, and never echoes the URL", async () => {
    const pooled = "postgres://app:hunter2-hunter2@aws-0-eu.pooler.supabase.com:6543/postgres";
    for (const adapter of ["postgresjs", "pg", "neon"] as const) {
      const { fixture, refresh } = await fakeFacts([], pooled);
      const result = await okModelDoctor({
        cwd: fixture.root,
        env: "dev",
        refresh,
        probe: server([]),
        spawn: okCheck,
        adapter,
      });
      expect(codes(result!.findings, "warn")).toContain("db_pooler");
      const message = result!.findings.find((f) => f.code === "db_pooler")!.message;
      expect(message).toContain("Supavisor");
      expect(message).toContain("named prepared statements stay off");
      expect(leaks(JSON.stringify(result), pooled)).toEqual([]);
    }
  });

  test("a pooled URL on bun, or a direct URL on any adapter, is no pooler finding", async () => {
    const pooled = await fakeFacts([], "postgres://app:b@db.internal:6432/x");
    const onBun = await okModelDoctor({
      cwd: pooled.fixture.root,
      env: "dev",
      refresh: pooled.refresh,
      probe: server([]),
      spawn: okCheck,
      adapter: "bun",
    });
    expect(onBun!.findings.map((f) => f.code)).not.toContain("db_pooler");

    const direct = await fakeFacts([], "postgres://app:b@127.0.0.1:5432/x");
    const onPg = await okModelDoctor({
      cwd: direct.fixture.root,
      env: "dev",
      refresh: direct.refresh,
      probe: server([]),
      spawn: okCheck,
      adapter: "pg",
    });
    expect(onPg!.findings.map((f) => f.code)).not.toContain("db_pooler");
  });

  test("no URL for the target says where to set one", async () => {
    const { fixture, refresh } = await fakeFacts();
    await fixture.envLocal("");
    await Bun.write(`${fixture.root}/.env.local`, "");
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "dev",
      refresh,
      probe: server([]),
    });
    expect(codes(result!.findings)).toContain("db_unreachable");
    expect(result!.findings.find((f) => f.code === "db_unreachable")?.message).toContain(
      "--env dev",
    );
  });

  test("a test or prod run with several targets and no --target does not guess", async () => {
    const fixture = await okModelApp({
      config:
        'targets: { dev: "postgres://a:b@127.0.0.1:1/a", prod: "postgres://a:b@127.0.0.1:1/b" },',
    });
    apps.push(fixture);
    const { refresh } = await fakeFacts();
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "test",
      refresh,
      probe: server([]),
    });
    expect(codes(result!.findings, "warn")).toContain("okmodel_target");
    expect(codes(result!.findings)).toEqual([]);
  });

  test("a schema module that throws is one error naming the file; no live check runs", async () => {
    const fixture = await app();
    await fixture.schema(`${notesSchema()}\nthrow new Error("boom mid-edit");\n`);
    let probed = false;
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "dev",
      probe: async () => {
        probed = true;
        return { versionNum: 160_000, extensions: new Set() };
      },
    });
    expect(codes(result!.findings)).toEqual(["okmodel_schema"]);
    expect(result!.findings[0]!.message).toContain("db/schema.ts");
    expect(probed).toBe(false);
  });

  test("--offline-style runs (skipDbDrift) read no database", async () => {
    const { fixture, refresh } = await fakeFacts();
    let probed = false;
    const result = await okModelDoctor({
      cwd: fixture.root,
      env: "dev",
      offline: true,
      refresh,
      probe: async () => {
        probed = true;
        return { versionNum: 0, extensions: new Set() };
      },
    });
    expect(probed).toBe(false);
    expect(codes(result!.findings)).toEqual([]);
  });
});
