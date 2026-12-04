/**
 * The OKModel CLI pieces that need no database: output scrubbing, target choice,
 * the `okm` child runner, the dev push, the panel state, and `oke check --okm`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RefreshFactsResult } from "../../schema-facts/run.ts";
import { defineSeed, type SeedFn } from "../../elements/store/seed.ts";
import { createFx } from "../../kernel/fx.ts";
import { runCheck, type CheckReport } from "../check.ts";
import { runDb } from "../db.ts";
import { createDevSchemaFacts } from "../dev-schema-facts.ts";
import {
  chooseTarget,
  detectOkModelApp,
  OkModelNotInstalledError,
  resolveOkModel,
  type MigrateApi,
} from "./app.ts";
import { executeOkModelDb, pendingMigrations, type DbReport } from "./db.ts";
import { createOkModelDevPush, failedPushFile, pushLine } from "./dev-push.ts";
import { runOkm, scrub, secretsOf, type OkmSpawn } from "./okm.ts";
import { formatOkModelState, loadOkModelDbState } from "./state.ts";
import { leaks, okModelApp, type OkModelFixture } from "./test-helpers.ts";

const apps: OkModelFixture[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.cleanup();
});
async function app(): Promise<OkModelFixture> {
  const fixture = await okModelApp();
  apps.push(fixture);
  return fixture;
}

const envelope = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema: "okm.cli/1",
    command: "x",
    okmVersion: "0.11.1",
    capabilities: [],
    ok: true,
    exit: 0,
    data: {},
    errors: [],
    warnings: [],
    truncated: false,
    outFile: null,
    ...over,
  });

/** A launcher that answers every `okm` call with one canned document. */
const answer =
  (exit: number, doc: string, stderr = ""): OkmSpawn =>
  async () => ({ exit, stdout: doc, stderr });

describe("scrub", () => {
  const url = "postgres://app:s3cr3t-pass@db.internal:5432/main";
  test("removes URLs and every secret value, wherever they appear", () => {
    const text = `could not connect to ${url}, retry; password s3cr3t-pass was refused; postgresql://x:y@h/d`;
    const out = scrub(text, secretsOf([url]));
    expect(leaks(out, url)).toEqual([]);
    expect(out).not.toContain("s3cr3t-pass");
    expect(out).not.toContain("x:y@h");
  });

  test("keeps ordinary text, including https links", () => {
    expect(scrub("see https://okm.omqkhafi.dev/docs for okm")).toBe(
      "see https://okm.omqkhafi.dev/docs for okm",
    );
  });
});

describe("target choice", () => {
  test("--target wins; one target needs none", () => {
    expect(chooseTarget("staging", "prod", ["dev", "prod"])).toEqual({
      ok: true,
      target: "staging",
    });
    expect(chooseTarget(undefined, "dev", ["default"])).toEqual({ ok: true });
    expect(chooseTarget(undefined, "dev", undefined)).toEqual({ ok: true });
  });

  test("several targets: dev takes the one named dev, and only dev", () => {
    expect(chooseTarget(undefined, "dev", ["dev", "prod"])).toEqual({ ok: true, target: "dev" });
    expect(chooseTarget(undefined, "test", ["dev", "test", "prod"])).toEqual({ ok: true });
    expect(chooseTarget(undefined, "prod", ["dev", "prod"])).toEqual({ ok: true });
    const none = chooseTarget(undefined, "dev", ["staging", "prod"]);
    expect(none.ok).toBe(false);
    expect(none.ok === false && none.message).toContain('none is named "dev"');
  });
});

describe("the app's okmodel", () => {
  test("resolved from the app, with the okm script from its package.json", async () => {
    const fixture = await app();
    const install = resolveOkModel(fixture.root);
    expect(install.okm.endsWith("okm.js")).toBe(true);
    expect(install.migrate).toContain("migrate");
    expect(install.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("an app that did not install it gets one clear error, no download", async () => {
    const bare = await mkdtemp(join(tmpdir(), "oke-bare-"));
    try {
      expect(() => resolveOkModel(bare)).toThrow(OkModelNotInstalledError);
      const report = await executeOkModelDb("push", { cwd: bare, env: "dev", write: () => {} });
      expect(report.ok).toBe(false);
      expect(report.errors[0]?.code).toBe("okmodel-missing");
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  test("a directory without okmodel.config.ts is not an OKModel app and runs nothing", async () => {
    const bare = await mkdtemp(join(tmpdir(), "oke-bare-"));
    let ran = 0;
    try {
      const found = await detectOkModelApp(bare, async () => (ran++, {} as RefreshFactsResult));
      expect(found).toBeUndefined();
      expect(ran).toBe(0);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  test("a config whose schema module exports no OKModel schema stays a legacy app", async () => {
    const fixture = await app();
    const found = await detectOkModelApp(fixture.root, async () => ({
      ok: false,
      code: "no-export",
      message: "no export",
      keptLastGood: false,
    }));
    expect(found).toBeUndefined();
  });

  test("a schema that throws is still an OKModel app, with the error", async () => {
    const fixture = await app();
    const found = await detectOkModelApp(fixture.root, async () => ({
      ok: false,
      code: "throws",
      message: "boom",
      file: "db/schema.ts",
      keptLastGood: true,
    }));
    expect(found?.schemaError).toEqual({ message: "boom", file: "db/schema.ts" });
  });
});

describe("the okm child", () => {
  test("a document is parsed, scrubbed, and carries okm's exit code", async () => {
    const fixture = await app();
    const run = await runOkm(fixture.root, ["check"], {
      overlay: { DATABASE_URL: "postgres://u:hunter2-hunter2@h/d" },
      spawn: answer(
        1,
        envelope({
          ok: false,
          exit: 1,
          errors: [
            {
              code: "OKM1520",
              summary: "differs at postgres://u:hunter2-hunter2@h/d",
              fix: "fix hunter2-hunter2",
            },
          ],
        }),
      ),
    });
    expect(run.exit).toBe(1);
    expect(run.envelope?.errors[0]?.code).toBe("OKM1520");
    expect(JSON.stringify(run)).not.toContain("hunter2");
  });

  test("passes --json and the env overlay, and never the URL on the command line", async () => {
    const fixture = await app();
    let seen: { args: readonly string[]; env: Record<string, string> } | undefined;
    await runOkm(fixture.root, ["push", "--target", "dev"], {
      overlay: { DATABASE_URL: "postgres://u:p@h/d" },
      spawn: async (_script, args, options) => {
        seen = { args, env: options.env };
        return { exit: 0, stdout: envelope(), stderr: "" };
      },
    });
    expect(seen?.args).toEqual(["push", "--target", "dev", "--json"]);
    expect(seen?.env.DATABASE_URL).toBe("postgres://u:p@h/d");
  });

  test("no document: the failure is named, scrubbed, and never exit 0", async () => {
    const fixture = await app();
    const run = await runOkm(fixture.root, ["check"], {
      overlay: { DATABASE_URL: "postgres://u:hunter2-hunter2@h/d" },
      spawn: answer(0, "", "TypeError at postgres://u:hunter2-hunter2@h/d\nline two"),
    });
    expect(run.envelope).toBeUndefined();
    expect(run.exit).toBe(2);
    expect(run.failure).toContain("without a result");
    expect(run.failure).not.toContain("hunter2");
  });

  test("a child that runs too long is stopped with a message", async () => {
    const fixture = await app();
    const run = await runOkm(fixture.root, ["push"], {
      timeoutMs: 30,
      spawn: () => new Promise(() => {}),
    });
    expect(run.exit).toBe(2);
    expect(run.failure).toContain("did not finish");
  });
});

describe("migrations and status", () => {
  test("pending step ids group into migrations", () => {
    expect(pendingMigrations(["0002_add_tags:0", "0002_add_tags:1", "0003_x:0"])).toEqual([
      { id: "0002_add_tags", steps: 2 },
      { id: "0003_x", steps: 1 },
    ]);
    expect(pendingMigrations([])).toEqual([]);
  });

  const api = (status: MigrateApi["status"], apply?: MigrateApi["apply"]): MigrateApi => ({
    status,
    apply: apply ?? (async () => ({ target: "default", applied: [], text: "" })),
  });

  test("the panel state: pending migrations, drift, floor, and extensions", async () => {
    const fixture = await app();
    const state = await loadOkModelDbState(fixture.root, {
      app: {
        config: "okmodel.config.ts",
        facts: {
          version: 1,
          generatedAt: "",
          catalogHash: "h",
          minPostgres: 17,
          extensions: [{ name: "citext", reason: "type" }],
          tables: [],
        },
      },
      api: api(async () => [
        {
          target: "default",
          compatibility: "pending",
          pending: ["0002_a:0", "0002_a:1"],
          text: "",
        },
      ]),
      spawn: answer(
        1,
        envelope({
          ok: false,
          exit: 1,
          errors: [{ code: "OKM1520", summary: "The database differs from the schema." }],
        }),
      ),
    });
    expect(state).toMatchObject({
      target: "default",
      migrations: { state: "pending", pending: [{ id: "0002_a", steps: 2 }] },
      drift: { state: "drift" },
      minPostgres: 17,
      extensions: ["citext"],
    });
    expect(formatOkModelState(state!)).toEqual([
      "target      default",
      "migrations  1 pending: 0002_a",
      "drift       1 finding(s): OKM1520",
      "PostgreSQL  17 or later · extensions: citext",
    ]);
  });

  test("a clean database reads as current and none", async () => {
    const fixture = await app();
    const state = await loadOkModelDbState(fixture.root, {
      app: { config: "okmodel.config.ts" },
      api: api(async () => [
        { target: "default", compatibility: "up to date", pending: [], text: "" },
      ]),
      spawn: answer(0, envelope({ data: { status: "ok" } })),
    });
    expect(formatOkModelState(state!)).toEqual([
      "target      default",
      "migrations  current",
      "drift       none",
    ]);
  });

  test("an unreachable database reads as unknown with the reason, not a crash", async () => {
    const fixture = await app();
    const state = await loadOkModelDbState(fixture.root, {
      app: { config: "okmodel.config.ts" },
      api: api(async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { kind: "unavailable" });
      }),
      spawn: answer(
        5,
        envelope({
          ok: false,
          exit: 5,
          errors: [{ code: "unavailable", summary: "connect ECONNREFUSED" }],
        }),
      ),
    });
    expect(state?.migrations).toMatchObject({ state: "unknown" });
    expect(state?.drift).toMatchObject({ state: "unknown" });
    expect(formatOkModelState(state!)[1]).toContain("unknown — ");
  });

  test("a legacy app has no state", async () => {
    const bare = await mkdtemp(join(tmpdir(), "oke-bare-"));
    try {
      expect(await loadOkModelDbState(bare)).toBeUndefined();
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });
});

describe("oke dev push", () => {
  const failed = (fix: string): DbReport => ({
    ok: false,
    command: "push",
    engine: "okm",
    exit: 2,
    data: {},
    errors: [{ code: "driver", message: "A database error was returned (driver).", fix }],
    warnings: [],
  });

  test("a failure names the file okm could not load, else the schema file", () => {
    const loadFail = failed(
      "I could not load ./src/db/schema.ts, so I changed nothing. Fix the error above.",
    );
    expect(failedPushFile(loadFail, "db/schema.ts")).toBe("src/db/schema.ts");
    expect(failedPushFile(failed("Run the command again."), "db/schema.ts")).toBe("db/schema.ts");
    expect(failedPushFile(failed("x"), undefined)).toBe("okmodel.config.ts");
    const line = pushLine(loadFail, undefined, "okm push (schema change)");
    expect(line).toStartWith("okm push (schema change) failed — src/db/schema.ts: driver:");
    expect(line).toContain("the database and the last good state are unchanged");
    expect(line).not.toContain("\n");
  });

  test("a success is okm's own words, one line", () => {
    const report: DbReport = {
      ok: true,
      command: "push",
      engine: "okm",
      exit: 0,
      data: { text: "target default\napplied push-3\n" },
      errors: [],
      warnings: [],
    };
    expect(pushLine(report, undefined, "okm push (dev)")).toBe("okm push (dev): applied push-3");
  });

  test("pushes never overlap: a save during a push runs one more push after it", async () => {
    const fixture = await app();
    let running = 0;
    let peak = 0;
    let calls = 0;
    const push = createOkModelDevPush({
      cwd: fixture.root,
      spawn: async () => {
        calls += 1;
        running += 1;
        peak = Math.max(peak, running);
        await Bun.sleep(40);
        running -= 1;
        return {
          exit: 0,
          stdout: envelope({ data: { text: "target default\nno changes\n" } }),
          stderr: "",
        };
      },
    });
    const results = await Promise.all([push(), push(), push()]);
    expect(peak).toBe(1);
    expect(calls).toBe(2); // the first, and one more for the saves that arrived while it ran
    expect(results.every((r) => r.ok)).toBe(true);
  });

  test("an okm that cannot start is a failed result, never a throw", async () => {
    const fixture = await app();
    const push = createOkModelDevPush({
      cwd: fixture.root,
      schemaFile: () => "db/schema.ts",
      spawn: async () => {
        throw new Error("spawn failed");
      },
    });
    const result = await push();
    expect(result.ok).toBe(false);
    expect(result.code).toBe(2);
    expect(result.line).toContain("db/schema.ts");
  });
});

describe("oke dev schema facts decide the path", () => {
  const facts =
    (over: Partial<RefreshFactsResult> = {}) =>
    async () =>
      ({
        ok: false,
        code: "no-export",
        message: "m",
        file: "db/schema.ts",
        keptLastGood: false,
        ...over,
      }) as RefreshFactsResult;

  test("a config whose schema is not an OKModel schema leaves the app on drizzle", async () => {
    const fixture = await app();
    const dev = createDevSchemaFacts(fixture.root, () => {}, facts());
    expect(dev.okmodel()).toBe(true); // before the first run, the config is the only evidence
    await dev.refresh();
    expect(dev.okmodel()).toBe(false);
  });

  test("a schema that throws keeps the app on OKModel and names its module", async () => {
    const fixture = await app();
    const dev = createDevSchemaFacts(fixture.root, () => {}, facts({ code: "throws" }));
    await dev.refresh();
    expect(dev.okmodel()).toBe(true);
    expect(dev.file()).toBe("db/schema.ts");
    expect(dev.touches("db/schema.ts")).toBe(true);
    expect(dev.touches("src/flows/a.ts")).toBe(false);
  });

  test("no okmodel.config.ts: never on the OKModel path", async () => {
    const bare = await mkdtemp(join(tmpdir(), "oke-bare-"));
    try {
      expect(createDevSchemaFacts(bare, () => {}).okmodel()).toBe(false);
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });
});

describe("oke check --okm", () => {
  async function check(spawn: OkmSpawn): Promise<{ code: number; report: CheckReport }> {
    const fixture = await app();
    let text = "";
    const code = await runCheck({
      rootDir: fixture.root,
      json: true,
      okm: true,
      spawn,
      write: (t) => (text += t),
    });
    return { code, report: JSON.parse(text) as CheckReport };
  }

  test("okm errors are findings (exit 1); its warnings are listed and do not fail", async () => {
    const { code, report } = await check(
      answer(
        1,
        envelope({
          ok: false,
          exit: 1,
          errors: [{ code: "OKM1520", summary: "The database differs from the schema.", fix: "x" }],
          warnings: [{ code: "OKM2101", summary: "a type preference" }],
        }),
      ),
    );
    expect(code).toBe(1);
    expect(report.findings.map((f) => f.code)).toContain("OKM1520");
    expect(report.warnings).toEqual([{ code: "OKM2101", message: "a type preference" }]);
  });

  test("an okm that cannot connect is exit 2: could not run", async () => {
    const { code, report } = await check(
      answer(
        5,
        envelope({
          ok: false,
          exit: 5,
          errors: [{ code: "unavailable", summary: "connect ECONNREFUSED" }],
        }),
      ),
    );
    expect(code).toBe(2);
    expect(report.error?.code).toBe("unavailable");
  });

  test("a server older than the schema needs is a finding (okm exits 5 for it)", async () => {
    const { code, report } = await check(
      answer(
        5,
        envelope({
          ok: false,
          exit: 5,
          errors: [
            { code: "OKM1802", summary: "The server is PostgreSQL 16. This schema needs 18." },
          ],
        }),
      ),
    );
    expect(code).toBe(1);
    expect(report.findings.map((f) => f.code)).toContain("OKM1802");
  });

  test("a target refusal (OKM185x) is could-not-run, not a finding", async () => {
    const { code } = await check(
      answer(
        2,
        envelope({
          ok: false,
          exit: 2,
          errors: [{ code: "OKM1853", summary: "Several targets; pass --target." }],
        }),
      ),
    );
    expect(code).toBe(2);
  });

  test("without --okm no child runs", async () => {
    const fixture = await app();
    let spawned = 0;
    let text = "";
    await runCheck({
      rootDir: fixture.root,
      json: true,
      spawn: async () => (spawned++, { exit: 0, stdout: envelope(), stderr: "" }),
      write: (t) => (text += t),
    });
    expect(spawned).toBe(0);
    expect(JSON.parse(text).warnings).toBeUndefined();
  });
});

describe("oke db seed on an OKModel app", () => {
  test("stays on defineSeed: same path as any app, and okm is never run", async () => {
    const fixture = await app();
    const ran: string[] = [];
    const essential: SeedFn = async function essential() {
      ran.push("essential");
    };
    let out = "";
    let spawned = 0;
    const code = await runDb("seed", {
      cwd: fixture.root,
      env: "dev",
      force: true,
      write: (t) => (out += t),
      seedDef: defineSeed({ essential }),
      createFx: async () => ({ fx: createFx({ flow: "oke.db.seed.test" }), stop: async () => {} }),
      okmodel: { spawn: async () => (spawned++, { exit: 0, stdout: envelope(), stderr: "" }) },
    });
    expect(code).toBe(0);
    expect(ran).toEqual(["essential"]);
    expect(out).toContain("oke db seed: ok");
    expect(spawned).toBe(0);
  });
});
