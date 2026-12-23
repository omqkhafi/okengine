/**
 * perf-report logic. Deterministic only: no timing is asserted here.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BudgetsSnapshot } from "../../src/release/measure.ts";
import { formatLevel1, level1Flags } from "./level1.ts";
import { formatLevel2Suite, pairRounds, parseMitata } from "./level2.ts";
import { formatNoise } from "./noise.ts";
import { parseHotPaths, touchedHotPaths } from "./perf-md.ts";
import { interleave, median, spread } from "./stats.ts";
import { modulesFlagged, newDependencies, timingFlagged } from "./thresholds.ts";

describe("PERF.md hot paths", () => {
  test("the real table parses and every bench file exists", async () => {
    const hotPaths = parseHotPaths(
      await Bun.file(resolve(import.meta.dir, "../../PERF.md")).text(),
    );
    expect(hotPaths.length).toBeGreaterThan(0);
    for (const hot of hotPaths) {
      expect(await Bun.file(resolve(import.meta.dir, "../..", hot.benchFile)).exists()).toBe(true);
      for (const file of hot.files.filter((f) => !f.endsWith("/"))) {
        expect(await Bun.file(resolve(import.meta.dir, "../..", file)).exists()).toBe(true);
      }
    }
  });

  test("candidates are not hot paths", () => {
    const md = [
      "## Hot paths",
      "",
      "| Files | Function | Why | Bench | Platform baseline |",
      "| --- | --- | --- | --- | --- |",
      "| `src/a.ts`, `src/dir/` | `a()` | because | `bun src/a.bench.ts` | `x()` |",
      "| `src/none.ts` | `n()` | no bench yet | — | — |",
      "",
      "### Candidates, not approved",
      "",
      "| Area | Where | Bench |",
      "| --- | --- | --- |",
      "| Routing | `src/kernel/router.ts` | `src/kernel/r.bench.ts` |",
    ].join("\n");
    const hotPaths = parseHotPaths(md);
    expect(hotPaths.map((h) => h.fn)).toEqual(["a()"]);
    const touched = touchedHotPaths(hotPaths, [
      "src/dir/deep/x.ts",
      "src/other.ts",
      "src/kernel/router.ts",
    ]);
    expect(touched).toHaveLength(1);
    expect(touched[0]!.matched).toEqual(["src/dir/deep/x.ts"]);
    expect(touchedHotPaths(hotPaths, ["src/a.ts"])).toHaveLength(1);
    expect(touchedHotPaths(hotPaths, ["src/ab.ts", "docs/a.ts"])).toHaveLength(0);
  });
});

describe("thresholds", () => {
  test("modules: 3 or more AND over 5%", () => {
    expect(modulesFlagged(100, 103)).toBe(false); // 3 but only 3%
    expect(modulesFlagged(100, 106)).toBe(true);
    expect(modulesFlagged(10, 12)).toBe(false); // 20% but only 2
    expect(modulesFlagged(10, 13)).toBe(true);
    expect(modulesFlagged(50, 40)).toBe(false); // shrinking is never flagged
  });

  test("new dependency is any name the base lacks", () => {
    expect(newDependencies({ a: "1" }, { a: "2", c: "1", b: "1" })).toEqual(["b", "c"]);
    expect(newDependencies({ a: "1" }, {})).toEqual([]);
  });

  test("timing: 5% until a noise figure exists, then 3× noise; faster is never flagged", () => {
    expect(timingFlagged(0.04)).toBe(false);
    expect(timingFlagged(0.06)).toBe(true);
    expect(timingFlagged(-0.5)).toBe(false);
    expect(timingFlagged(0.06, 0.03)).toBe(false);
    expect(timingFlagged(0.1, 0.03)).toBe(true);
  });
});

describe("paired statistics", () => {
  test("median and spread", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(spread([5, 1, 9])).toEqual({ min: 1, max: 9 });
  });

  test("interleave alternates who goes first and balances both sides", () => {
    expect(interleave(4)).toEqual(["base", "pr", "pr", "base", "base", "pr", "pr", "base"]);
    expect(interleave(5).filter((s) => s === "base")).toHaveLength(5);
  });
});

describe("Level 1 report", () => {
  const snapshot: BudgetsSnapshot = {
    measuredAt: "2026-12-21T00:00:00.000Z",
    version: "0.25.0",
    budgets: [
      {
        id: "kernelEdgeGzipBytes",
        label: "Kernel (edge profile)",
        value: 100,
        limit: 200,
        unit: "bytes",
        gate: "absolute",
        group: "core",
        ok: true,
      },
      {
        id: "export:./a",
        label: "a",
        value: 5000,
        limit: 4300,
        unit: "bytes",
        gate: "regression",
        group: "exports",
        ok: true,
        flagged: true,
        modules: 20,
      },
      {
        id: "export:./b",
        label: "b",
        value: 1000,
        limit: 1256,
        unit: "bytes",
        gate: "regression",
        group: "exports",
        ok: true,
        modules: 5,
      },
    ],
  };
  const stored: BudgetsSnapshot = {
    ...snapshot,
    version: "0.24.1",
    budgets: [
      { ...snapshot.budgets[0]!, value: 90 },
      {
        id: "export:./a",
        label: "a",
        value: 4000,
        limit: 4256,
        unit: "bytes",
        gate: "regression",
        group: "exports",
        ok: true,
        modules: 10,
      },
      {
        id: "export:./b",
        label: "b",
        value: 1000,
        limit: 1256,
        unit: "bytes",
        gate: "regression",
        group: "exports",
        ok: true,
      },
    ],
  };
  const input = {
    snapshot,
    stored,
    pkg: { dependencies: { a: "1", fresh: "1" } },
    basePkg: { dependencies: { a: "1" } },
    measureSeconds: 1.2,
  };

  test("flags bytes, modules and a new dependency; a quiet row is not flagged", () => {
    const flags = level1Flags(input);
    expect(flags.map((f) => f.metric)).toEqual([
      "a",
      "a (build-graph modules)",
      "New runtime dependency",
    ]);
    expect(flags[0]!.detail).toContain("against budgets.json");
  });

  test("markdown says report-only, names the build-graph, and prints the time", () => {
    const md = formatLevel1({ ...input, jobSeconds: 58 });
    expect(md).toContain("Report-only");
    expect(md).toContain("build-graph");
    expect(md).toContain("job so far 58 s");
    expect(md).toContain("no stored count"); // b has a count now and none stored
  });

  test("a hard-cap failure is shown as such, not as a flag", () => {
    const failing = { ...snapshot, budgets: [{ ...snapshot.budgets[0]!, value: 300, ok: false }] };
    expect(level1Flags({ ...input, snapshot: failing, basePkg: undefined })[0]!.detail).toContain(
      "hard cap",
    );
  });
});

describe("Level 2 report", () => {
  const json = JSON.stringify({
    layout: [],
    benchmarks: [
      { alias: "ref()", group: 1, baseline: true, runs: [{ stats: { avg: 50 } }] },
      { alias: "okid()", group: 1, baseline: false, runs: [{ stats: { avg: 100 } }] },
    ],
  });

  test("parseMitata tolerates leading noise", () => {
    const withLayout = json.replace(/^\{/, '{"layout":[],');
    expect(parseMitata(`warming up\n${withLayout}`).map((r) => r.alias)).toEqual([
      "ref()",
      "okid()",
    ]);
    expect(parseMitata(withLayout)[1]!.avg).toBe(100);
  });

  test("pairs rounds, reports median, spread, ratio to the baseline, and flags only a slowdown", () => {
    const round = (avgs: [number, number]) => [
      { alias: "ref()", group: 1, baseline: true, avg: avgs[0] },
      { alias: "okid()", group: 1, baseline: false, avg: avgs[1] },
    ];
    const rows = pairRounds(
      [round([50, 100]), round([50, 104]), round([50, 102])],
      [round([50, 120]), round([50, 118]), round([50, 125])],
    );
    const md = formatLevel2Suite(
      {
        files: ["src/kernel/new-id.ts"],
        fn: "okid()",
        benchFile: "src/kernel/ids.bench.ts",
        benchCommand: "bun src/kernel/ids.bench.ts",
        baseline: "ref()",
      },
      ["src/kernel/new-id.ts"],
      rows,
      3,
    );
    expect(md).toContain(
      "| okid() | 102.0 ns (100.0 ns–104.0 ns) | 120.0 ns (118.0 ns–125.0 ns) | +17.6% | 2.04× → 2.40× | ⚑ slower |",
    );
    expect(md).toContain("| ref() |");
    expect(md.split("\n").find((l) => l.startsWith("| ref()"))).toContain("| — | — |");
  });
});

describe("CI wiring", () => {
  const root = resolve(import.meta.dir, "../..");
  const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("  perf-report:"));

  test("perf-report never blocks and the old bench job is gone", () => {
    expect(job).toContain("continue-on-error: true");
    expect(job).toContain("bun run perf:l1");
    expect(job).toContain("bun run perf:l2");
    expect(job).not.toContain("pull-requests: write");
    expect(ci).not.toContain("bench (non-gating)");
    expect(ci).not.toContain("ids.bench");
  });

  test("Level 3 runs by hand only", () => {
    const yml = readFileSync(resolve(root, ".github/workflows/perf-profile.yml"), "utf8");
    expect(yml).toContain("workflow_dispatch:");
    expect(yml).not.toMatch(/^\s+(push|pull_request|schedule):/m);
  });

  test("noise table reports the largest spread as the suite figure", () => {
    const md = formatNoise(
      "x.bench.ts",
      new Map([
        ["a", [100, 110, 105]],
        ["b", [50, 50, 50]],
      ]),
    );
    expect(md).toContain("| a | 3 | 105.0 ns | 9.5% |");
    expect(md).toContain("| b | 3 | 50.0 ns | 0.0% |");
    expect(md).toContain("Suite noise: 9.5%");
  });
});
