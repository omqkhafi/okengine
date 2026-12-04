/**
 * The `okm` child's time limit: a child that outlives it is killed, the report
 * says it was stopped and where to look, and no second `okm` starts beside it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { executeOkModelDb } from "./db.ts";
import { createOkModelDevPush, pushLine } from "./dev-push.ts";
import { runOkm, spawnOkm } from "./okm.ts";
import { finishes, hangingOkm, okModelApp, type OkModelFixture } from "./test-helpers.ts";

const apps: OkModelFixture[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.cleanup();
});
async function app(): Promise<OkModelFixture> {
  const fixture = await okModelApp({ config: 'database: "postgres://u:p@127.0.0.1:1/x",' });
  apps.push(fixture);
  return fixture;
}

const DOCUMENT = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema: "okm.cli/1",
    command: "push",
    okmVersion: "0.11.1",
    capabilities: [],
    ok: true,
    exit: 0,
    data: { text: "target default\nno changes\n" },
    errors: [],
    warnings: [],
    truncated: false,
    outFile: null,
    ...over,
  });

describe("a child that outlives the time limit", () => {
  test("is killed at the limit, and the report says it was stopped", async () => {
    const fixture = await app();
    const child = hangingOkm();
    const started = Date.now();
    const run = await runOkm(fixture.root, ["push"], {
      timeoutMs: 30,
      graceMs: 500,
      spawn: child.spawn,
    });
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(child.exited).toEqual([true]); // it had exited before the report came back
    expect(Date.now() - started).toBeLessThan(400);
    expect(run).toMatchObject({ exit: 2, timedOut: "stopped" });
    expect(run.envelope).toBeUndefined();
    expect(run.failure).toContain("did not finish in 0.03 s");
    expect(run.failure).toContain("the run was stopped");
    expect(run.failure).toContain("`oke db status`");
  });

  test("one that ignores SIGTERM gets SIGKILL", async () => {
    const fixture = await app();
    const child = hangingOkm({ diesOn: ["SIGKILL"] });
    const run = await runOkm(fixture.root, ["push"], {
      timeoutMs: 20,
      graceMs: 30,
      spawn: child.spawn,
    });
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(run.timedOut).toBe("stopped");
  });

  test("one that survives both says so, and nothing starts beside it until it exits", async () => {
    const fixture = await app();
    const child = hangingOkm({ diesOn: [] });
    const run = await runOkm(fixture.root, ["push"], {
      timeoutMs: 20,
      graceMs: 20,
      spawn: child.spawn,
    });
    expect(run.timedOut).toBe("running");
    expect(run.failure).toContain("could not be stopped");
    expect(run.failure).toContain("`oke db status`");

    let spawned = 0;
    const refused = await runOkm(fixture.root, ["check"], {
      spawn: finishes(() => (spawned++, { exit: 0, stdout: DOCUMENT(), stderr: "" })),
    });
    expect(spawned).toBe(0);
    expect(refused.failure).toContain("an earlier okm run could not be stopped");

    child.releaseAll();
    await Bun.sleep(5);
    const after = await runOkm(fixture.root, ["check"], {
      spawn: finishes(() => (spawned++, { exit: 0, stdout: DOCUMENT(), stderr: "" })),
    });
    expect(spawned).toBe(1);
    expect(after.envelope?.ok).toBe(true);
  });

  test("a run that finishes in time is untouched: no signal, no flag", async () => {
    const fixture = await app();
    const child = hangingOkm({ hangs: 0, later: { exit: 0, stdout: DOCUMENT(), stderr: "" } });
    const run = await runOkm(fixture.root, ["push"], { spawn: child.spawn });
    expect(run.envelope?.ok).toBe(true);
    expect(run.timedOut).toBeUndefined();
    expect(child.signals).toEqual([]);
  });
});

describe("the real child", () => {
  test("a process that outlives the limit is killed: it is gone when the report returns", async () => {
    const fixture = await app();
    const script = join(fixture.root, "sleep.ts");
    const pidFile = join(fixture.root, "pid");
    await Bun.write(
      script,
      `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));\nawait Bun.sleep(60_000);\n`,
    );
    const run = await runOkm(fixture.root, ["push"], {
      timeoutMs: 2500,
      graceMs: 3000,
      spawn: (_okm, _args, options) => spawnOkm(script, [], options),
    });
    expect(run.timedOut).toBe("stopped");
    const pid = Number(await Bun.file(pidFile).text());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(); // no such process
  });
});

describe("okm runs never overlap", () => {
  test("a call waits for the one before it, and for a stopped child to exit", async () => {
    const fixture = await app();
    // The first child needs 60 ms to die after SIGTERM; the second must not start before.
    const hang = hangingOkm({
      exitAfterMs: 60,
      later: { exit: 0, stdout: DOCUMENT(), stderr: "" },
    });
    const first = runOkm(fixture.root, ["push"], {
      timeoutMs: 20,
      graceMs: 500,
      spawn: hang.spawn,
    });
    let firstExitedWhenSecondStarted: boolean | undefined;
    const second = runOkm(fixture.root, ["check"], {
      spawn: (...call) => {
        firstExitedWhenSecondStarted = hang.exited[0];
        return hang.spawn(...call);
      },
    });
    const [a, b] = await Promise.all([first, second]);
    expect(a.timedOut).toBe("stopped");
    expect(firstExitedWhenSecondStarted).toBe(true);
    expect(b.envelope?.ok).toBe(true);
  });
});

describe("the dev push line", () => {
  const report = (over: Record<string, unknown>) =>
    ({
      ok: false,
      command: "push",
      engine: "okm",
      exit: 2,
      data: {},
      errors: [{ code: "OKM1530", message: "ambiguous rename" }],
      warnings: [],
      ...over,
    }) as Parameters<typeof pushLine>[0];
  const line = (r: Parameters<typeof pushLine>[0]) =>
    pushLine(r, "src/db/schema.ts", "okm push (schema change)");

  test("a failure whose document applied nothing says unchanged", () => {
    const text = line(report({}));
    expect(text).toContain("failed — src/db/schema.ts: OKM1530: ambiguous rename");
    expect(text).toContain("the database and the last good state are unchanged");
  });

  test("a stopped run says it was stopped and names oke db status, never unchanged", () => {
    const stopped = line(
      report({
        okmExit: 2,
        data: { noDocument: true, timedOut: "stopped" },
        errors: [
          {
            code: "okm",
            message:
              "okm push did not finish in 120 s; the run was stopped. Check the database with `oke db status`.",
          },
        ],
      }),
    );
    expect(stopped).toContain("stopped — src/db/schema.ts");
    expect(stopped).toContain("the run was stopped");
    expect(stopped).toContain("`oke db status`");
    expect(stopped).not.toContain("unchanged");
    expect(stopped).not.toContain("okm: okm");
  });

  test("a crash with no document, or a partly applied one, does not claim unchanged either", () => {
    const crashed = line(
      report({
        data: { noDocument: true },
        errors: [{ code: "okm", message: "okm exited 1 without a result" }],
      }),
    );
    expect(crashed).not.toContain("unchanged");
    expect(crashed).toContain("`oke db status`");
    const partial = line(report({ data: { text: "target default\napplied push-4\n" } }));
    expect(partial).not.toContain("unchanged");
    const midStep = line(report({ errors: [{ code: "OKM1555", message: "step failed" }] }));
    expect(midStep).not.toContain("unchanged");
  });

  test("a long reason is cut, the note is not", () => {
    const text = line(report({ errors: [{ code: "OKM1530", message: "x".repeat(500) }] }));
    expect(text.length).toBeLessThanOrEqual(240);
    expect(text).toEndWith("are unchanged)");
  });

  test("a second dev push after a timeout starts only once the first child has exited", async () => {
    const fixture = await app();
    const hang = hangingOkm({
      exitAfterMs: 60,
      later: {
        exit: 1,
        stdout: DOCUMENT({
          ok: false,
          exit: 1,
          data: {},
          errors: [{ code: "OKM1530", kind: "x", summary: "ambiguous rename" }],
        }),
        stderr: "",
      },
    });
    let exitedAtSecondStart: boolean | undefined;
    const push = createOkModelDevPush({
      cwd: fixture.root,
      schemaFile: () => "src/db/schema.ts",
      limits: { timeoutMs: 20, graceMs: 500 },
      spawn: (...call) => {
        if (hang.exited.length === 1) exitedAtSecondStart = hang.exited[0];
        return hang.spawn(...call);
      },
    });
    const first = push("okm push (schema change)");
    await Bun.sleep(5);
    const second = push("okm push (schema change)"); // a save while the first push still runs
    const result = await Promise.all([first, second]);
    expect(exitedAtSecondStart).toBe(true);
    expect(hang.signals).toEqual(["SIGTERM"]);
    // Both calls share the run; its result is the last push's (the one after the timeout).
    expect(result[0].ok).toBe(false);
    expect(result[0].line).toContain("failed — src/db/schema.ts: OKM1530");
  });

  test("an end-to-end timeout through executeOkModelDb reports it as data and text", async () => {
    const fixture = await app();
    const hang = hangingOkm();
    const out = await executeOkModelDb("push", {
      cwd: fixture.root,
      env: "dev",
      write: () => {},
      spawn: hang.spawn,
      limits: { timeoutMs: 20, graceMs: 500 },
    });
    expect(out.ok).toBe(false);
    expect(out.exit).toBe(2);
    expect(out.data).toMatchObject({ noDocument: true, timedOut: "stopped" });
    expect(pushLine(out, undefined, "okm push (dev)")).toContain("stopped — okmodel.config.ts");
  });
});
