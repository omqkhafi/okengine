/**
 * `oke db` on OKModel against a real PostgreSQL (`OKE_TEST_POSTGRES_URL`; skipped without one).
 *
 * The app reads its URL from `DATABASE_URL`, which only `.env.local` sets: the
 * `dev` overlay is what gives it a database. No output may carry that URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { runDb, type DbOkModelOptions, type DbSubcommand } from "../db.ts";
import { detectOkModelApp } from "./app.ts";
import { notesSchema, okModelApp, leaks, TAGS_TABLE, type OkModelFixture } from "./test-helpers.ts";

const db = await isolatedPostgres();
const url = db?.url ?? "";
const available = OKE_TEST_POSTGRES_URL !== undefined;

let app: OkModelFixture;
let savedUrl: string | undefined;
/** Everything every command printed: the leak check reads it once, at the end. */
let transcript = "";

beforeAll(async () => {
  savedUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  if (!available) return;
  app = await okModelApp();
  await app.envLocal(url);
});
afterAll(async () => {
  if (savedUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedUrl;
  await app?.cleanup();
});

async function oke(
  sub: DbSubcommand,
  okmodel: DbOkModelOptions = {},
  root: () => string = () => app.root,
): Promise<{ code: number; out: string; json: Record<string, unknown> }> {
  let out = "";
  const code = await runDb(sub, {
    cwd: root(),
    env: "dev",
    write: (t) => {
      out += t;
    },
    okmodel,
  });
  transcript += out;
  const json = okmodel.json === true ? (JSON.parse(out) as Record<string, unknown>) : {};
  return { code, out, json };
}

async function columns(table: string): Promise<string[]> {
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    const rows = (await sql.unsafe(
      `select column_name from information_schema.columns where table_name = '${table}' order by 1`,
    )) as { column_name: string }[];
    return rows.map((r) => r.column_name);
  } finally {
    await sql.close();
  }
}

describe.skipIf(!available)("oke db on OKModel (real PostgreSQL)", () => {
  test("an app with okmodel.config.ts and an OKModel schema is on the OKModel path; a legacy app is not", async () => {
    expect(await detectOkModelApp(app.root)).toMatchObject({ config: "okmodel.config.ts" });
    const legacy = await mkdtemp(join(tmpdir(), "oke-legacy-"));
    try {
      expect(await detectOkModelApp(legacy)).toBeUndefined();
    } finally {
      await rm(legacy, { recursive: true, force: true });
    }
  });

  test("generate writes the first migration; migrate applies it; status is clean", async () => {
    const generated = await oke("generate", { name: "init" });
    expect(generated.code).toBe(0);
    expect(generated.out).toContain("oke db generate: wrote migrations/");
    expect(await Bun.file(join(app.root, "migrations/0001_init.sql")).exists()).toBe(true);

    const before = await oke("status", { json: true });
    expect(before.code).toBe(0);
    expect(before.json).toMatchObject({ command: "status", engine: "okmodel/migrate" });

    const migrated = await oke("migrate");
    expect(migrated.code).toBe(0);
    expect(migrated.out).toContain("oke db migrate: applied");
    expect(await columns("notes")).toEqual(["id", "title"]);

    const status = await oke("status", { json: true });
    expect(status.code).toBe(0);
    expect(status.json).toMatchObject({
      ok: true,
      command: "status",
      engine: "okmodel/migrate",
      target: "default",
      data: {
        targets: [{ target: "default", state: "current", pending: [], migrations: [] }],
        minPostgres: 15,
        extensions: [],
      },
    });
    const human = await oke("status");
    expect(human.out).toContain("oke db status (target default): current");
    expect(human.out).toContain("PostgreSQL 15 or later · extensions: none");

    const again = await oke("migrate");
    expect(again.out).toContain("already current");
  });

  test("check is clean, then reports a column added by hand as OKM1520 (exit 1)", async () => {
    const clean = await oke("check");
    expect(clean.code).toBe(0);
    expect(clean.out).toContain("✓ no findings");

    const sql = new Bun.SQL(url, { max: 1 });
    await sql.unsafe('alter table notes add column "byHand" text');
    await sql.close();

    const drifted = await oke("check", { json: true });
    expect(drifted.code).toBe(1);
    expect(drifted.json).toMatchObject({
      ok: false,
      command: "check",
      engine: "okm",
      exit: 1,
      okmExit: 1,
    });
    expect((drifted.json.errors as { code: string }[])[0]?.code).toBe("OKM1520");
    expect((await oke("check")).out).toContain("✗ OKM1520");
  });

  test("oke check --database adds the same finding; offline oke check does not", async () => {
    const { runCheck } = await import("../check.ts");
    let offline = "";
    expect(await runCheck({ rootDir: app.root, json: true, write: (t) => (offline += t) })).toBe(1);
    // Offline findings only (no engine store here), none from the database.
    expect(JSON.parse(offline).findings.map((f: { code: string }) => f.code)).not.toContain(
      "OKM1520",
    );

    let withOkm = "";
    const code = await runCheck({
      rootDir: app.root,
      json: true,
      database: true,
      env: "dev",
      write: (t) => (withOkm += t),
    });
    transcript += withOkm;
    expect(code).toBe(1);
    expect(JSON.parse(withOkm).findings.map((f: { code: string }) => f.code)).toContain("OKM1520");
  });

  test("push removes the drift, then applies a changed schema", async () => {
    // Drift with no schema change: the column added by hand goes.
    const fixed = await oke("push", { json: true });
    expect(fixed.code).toBe(0);
    expect(fixed.json).toMatchObject({ ok: true, command: "push", engine: "okm", exit: 0 });
    expect(await columns("notes")).toEqual(["id", "title"]);
    expect((await oke("check")).code).toBe(0);

    await app.schema(notesSchema(", pages: t.integer().nullable()", TAGS_TABLE));
    expect((await oke("push")).code).toBe(0);
    expect(await columns("notes")).toEqual(["id", "pages", "title"]);
    expect(await columns("tags")).toEqual(["id", "label"]);
    expect((await oke("check")).code).toBe(0);
    expect((await oke("push")).out).toContain("no changes");
  });

  test("a decision okm will not take for you fails the push with its message (okm exit 3 is exit 2 here)", async () => {
    const sql = new Bun.SQL(url, { max: 1 });
    await sql.unsafe('alter table tags add column "oldName" text');
    await sql.close();
    await app.schema(
      notesSchema(
        ", pages: t.integer().nullable()",
        TAGS_TABLE.replace("label: t.text()", "label: t.text(), name: t.text().nullable()"),
      ),
    );
    const pushed = await oke("push", { json: true });
    expect(pushed.code).toBe(2);
    expect(pushed.json).toMatchObject({ okmExit: 3 });
    expect((pushed.json.errors as { code: string }[])[0]?.code).toBe("OKM1530");
    expect(await columns("tags")).toContain("oldName");
    const cleanup = new Bun.SQL(url, { max: 1 });
    await cleanup.unsafe('alter table tags drop column "oldName"');
    await cleanup.close();
    await app.schema(notesSchema(", pages: t.integer().nullable()", TAGS_TABLE));
  });

  test("a failing schema keeps the last good state: the database and the facts file", async () => {
    const factsFile = Bun.file(join(app.root, ".oke/schema-facts.json"));
    const factsBefore = await factsFile.text();
    const before = await columns("notes");
    await app.schema(`${notesSchema()}\nthrow new Error("boom mid-edit");\n`);

    const pushed = await oke("push");
    expect(pushed.code).toBe(2);
    expect(pushed.out).toContain("oke db push:");
    expect(await columns("notes")).toEqual(before);
    expect(await factsFile.text()).toBe(factsBefore);

    await app.schema(notesSchema(", pages: t.integer().nullable()", TAGS_TABLE));
    expect((await oke("push")).code).toBe(0);
  });

  test("an unreachable database fails with exit 2 and names no URL", async () => {
    const dead = await okModelApp();
    try {
      await dead.envLocal("postgres://nobody:s3cr3t-pass-word@127.0.0.1:1/none");
      // `generate` is offline; with a migration on disk, `migrate` has something to connect for.
      expect((await oke("generate", { name: "init" }, () => dead.root)).code).toBe(0);
      for (const sub of ["status", "migrate", "push", "check"] as const) {
        const result = await oke(sub, {}, () => dead.root);
        expect(result.code).toBe(2);
        expect(leaks(result.out, "postgres://nobody:s3cr3t-pass-word@127.0.0.1:1/none")).toEqual(
          [],
        );
      }
    } finally {
      await dead.cleanup();
    }
  });

  test("an sslmode OKModel refuses names the mode and the accepted ones, never the URL", async () => {
    const refused = await okModelApp();
    try {
      const secretUrl = "postgres://nobody:s3cr3t-pass-word@127.0.0.1:1/none?sslmode=prefer";
      await refused.envLocal(secretUrl);
      for (const sub of ["status", "check"] as const) {
        const result = await oke(sub, {}, () => refused.root);
        expect(result.code).not.toBe(0);
        expect(result.out).toContain("OKM1120: sslmode=prefer is not accepted");
        expect(result.out).toContain("Use disable, require, verify-ca, or verify-full");
        expect(leaks(result.out, secretUrl)).toEqual([]);
      }
    } finally {
      await refused.cleanup();
    }
  });

  test("a dev run with several targets uses the one named dev; test and prod never guess", async () => {
    const multi = await okModelApp({
      config: `targets: { dev: process.env.DATABASE_URL!, staging: "postgres://x:y@127.0.0.1:1/z" },`,
    });
    try {
      await multi.envLocal(url);
      const dev = await oke("status", { json: true }, () => multi.root);
      expect(dev.json).toMatchObject({ ok: true, target: "dev" });

      let out = "";
      const code = await runDb("status", {
        cwd: multi.root,
        env: "test",
        write: (t) => (out += t),
        okmodel: {},
      });
      expect(code).toBe(2);
      expect(out).toContain("oke db status:");
      transcript += out;
    } finally {
      await multi.cleanup();
    }
  });

  test("the process env is put back after a command", async () => {
    expect(process.env.DATABASE_URL).toBeUndefined();
    await oke("status");
    expect(process.env.DATABASE_URL).toBeUndefined();
  });

  test("nothing any command printed carries the database URL", () => {
    expect(transcript.length).toBeGreaterThan(500);
    expect(leaks(transcript, url)).toEqual([]);
  });
});

describe("oke db: legacy apps and usage", () => {
  let legacy: string;
  beforeEach(async () => {
    legacy = await mkdtemp(join(tmpdir(), "oke-legacy-"));
  });
  afterEach(async () => {
    await rm(legacy, { recursive: true, force: true });
  });

  test("OKModel-only flags and subcommands are refused by a legacy app", async () => {
    let out = "";
    const run = (sub: DbSubcommand, okmodel: DbOkModelOptions) =>
      runDb(sub, {
        cwd: legacy,
        env: "dev",
        write: (t) => (out += t),
        okmodel,
        skipEmit: true,
      });
    expect(
      await run("push", { json: true, legacyRefusals: ["oke db push: unknown flag --json"] }),
    ).toBe(1);
    expect(out).toBe("oke db push: unknown flag --json\n");
    out = "";
    expect(await run("status", {})).toBe(1);
    expect(out).toContain("this app is not on OKModel");
    out = "";
    expect(await run("check", {})).toBe(1);
    expect(out).toContain("this app is not on OKModel");
  });
});
