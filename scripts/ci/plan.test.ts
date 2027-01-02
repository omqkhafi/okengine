import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { quickSteps, SERVER_URLS } from "../ci-quick.ts";
import { postgresSuiteFiles } from "../postgres-suites.ts";
import { redisSuiteFiles } from "../redis-suites.ts";
import type { Tree } from "./graph.ts";
import { ALWAYS_SCANS, DATA_INPUTS, NOT_AN_INPUT, WIRING } from "./inputs.ts";
import {
  ALL_MAJORS,
  diskTree,
  IGNORED,
  isTestFile,
  makePlan,
  outputs,
  packTests,
  PR_MAJOR,
  summary,
  TEST_PACKING,
  type Plan,
  type PlanInput,
} from "./plan.ts";
import weights from "./weights.json" with { type: "json" };

const ROOT = join(import.meta.dir, "../..");

/** A repository in memory: `files` at the change, `base` what differs before it. */
function memory(files: Record<string, string>, base: Record<string, string> = {}): Tree {
  return {
    files: Object.keys(files),
    read: (path) => files[path],
    readBase: (path) => base[path] ?? files[path],
  };
}

function planOf(
  tree: Tree,
  changed: readonly string[] | null,
  extra: Partial<PlanInput> = {},
): Plan {
  return makePlan({ tree, changed, suites: { postgres: [], redis: [] }, ...extra });
}

const selected = (plan: Plan) => Object.keys(plan.picked).sort();

const PACKAGE = (extra: object = {}) =>
  JSON.stringify({ name: "okengine", version: "1.0.0", dependencies: { a: "1" }, ...extra });

const LOCK = (versions: Record<string, string>, needs: Record<string, object> = {}) =>
  JSON.stringify({
    lockfileVersion: 1,
    packages: Object.fromEntries(
      Object.entries(versions).map(([name, version]) => [
        name,
        [`${name}@${version}`, "", needs[name] ?? {}, `sha-${version}`],
      ]),
    ),
  });

/** leaf ← middle ← far, plus a barrel and a helper that also import leaf. */
const GRAPH = {
  "src/a/leaf.ts": "export const leaf = 1;",
  "src/a/middle.ts": 'import { leaf } from "./leaf.ts"; export const middle = leaf;',
  "src/a/far.ts": 'import { middle } from "./middle.ts"; export const far = middle;',
  "src/a/index.ts": 'export { leaf } from "./leaf.ts";',
  "src/a/test-helpers.ts": 'import { leaf } from "./leaf.ts"; export const helper = leaf;',
  "tests/one.test.ts": 'import { leaf } from "../src/a/leaf.ts"; leaf;',
  "tests/two.test.ts": 'import { middle } from "../src/a/middle.ts"; middle;',
  "tests/three.test.ts": 'import { far } from "../src/a/far.ts"; far;',
  "tests/barrel.test.ts": 'import { leaf } from "../src/a/index.ts"; leaf;',
  "tests/helper.test.ts": 'import { helper } from "../src/a/test-helpers.ts"; helper;',
  "package.json": PACKAGE(),
};

describe("selection", () => {
  test("follows two steps and stops at barrels and helpers", () => {
    expect(selected(planOf(memory(GRAPH), ["src/a/leaf.ts"]))).toEqual([
      "tests/one.test.ts",
      "tests/two.test.ts",
    ]);
  });

  test("a changed barrel or helper selects its own importers", () => {
    expect(selected(planOf(memory(GRAPH), ["src/a/index.ts"]))).toEqual(["tests/barrel.test.ts"]);
    expect(selected(planOf(memory(GRAPH), ["src/a/test-helpers.ts"]))).toEqual([
      "tests/helper.test.ts",
    ]);
  });

  test("shipped code with nothing close takes the nearest tests, never none", () => {
    const tree = memory({
      ...GRAPH,
      "src/a/deep.ts": "export const deep = 1;",
      "src/a/b.ts": 'export * from "./deep.ts";',
      "src/a/c.ts": 'export * from "./b.ts";',
      "tests/four.test.ts": 'import { deep } from "../src/a/c.ts"; deep;',
    });
    expect(selected(planOf(tree, ["src/a/deep.ts"]))).toEqual(["tests/four.test.ts"]);
  });

  test("shipped code no test reaches runs everything and says why", () => {
    const tree = memory({ ...GRAPH, "src/a/alone.ts": "export const alone = 1;" });
    const plan = planOf(tree, ["src/a/alone.ts"]);
    expect(plan.reach).toBe("no test reaches src/a/alone.ts");
    expect(selected(plan)).toHaveLength(5);
  });

  test("an entry file no test imports is left to the pack job", () => {
    const tree = memory({ ...GRAPH, "src/full.ts": "export const all = 1;" });
    const plan = planOf(tree, ["src/full.ts"]);
    expect([plan.reach, plan.pack]).toEqual([null, true]);
    expect(plan.notes.join()).toContain("the pack job builds and imports it");
  });

  test("an unreadable diff and an unknown source file run everything", () => {
    expect(planOf(memory(GRAPH), null).reach).toBe("the diff could not be computed");
    const tree = memory({ ...GRAPH, "tools/x.ts": "export const x = 1;" });
    expect(planOf(tree, ["tools/x.ts"]).reach).toBe("unknown source file: tools/x.ts");
  });

  test("the starters job runs for what a new app is made from, and on a full run", () => {
    const tree = memory({
      ...GRAPH,
      "src/cli/dev.ts": "export const dev = 1;",
      "src/tables/index.ts": "export const tables = 1;",
      "packages/create-oke/templates/blank/src/app.ts": "export {};",
    });
    for (const file of [
      "src/cli/dev.ts",
      "src/tables/index.ts",
      "packages/create-oke/templates/blank/src/app.ts",
      "package.json",
    ]) {
      expect([file, planOf(tree, [file]).starters]).toEqual([file, true]);
    }
    expect(planOf(tree, ["src/a/leaf.ts"]).starters).toBe(false);
    expect(planOf(tree, null, { full: "release run (v1.0.0)" }).starters).toBe(true);
    expect(outputs(planOf(tree, ["src/cli/dev.ts"]))).toContain("starters=true\n");
  });

  test("a docs change starts lint alone", () => {
    const plan = planOf(memory({ ...GRAPH, "CONTRIBUTING.md": "hi" }), ["CONTRIBUTING.md"]);
    expect(outputs(plan)).toContain("test=[]\npostgres=[]\n");
    expect([plan.typecheck, plan.site, plan.pack, plan.perfSize]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(summary(plan)).toContain("| test | skipped | no test reads this change |");
  });

  test("a full run takes every major and every test", () => {
    const tree = memory(GRAPH);
    const plan = planOf(tree, null, {
      full: "release run (v1.0.0)",
      suites: { postgres: ["tests/one.test.ts"], redis: ["tests/two.test.ts"] },
    });
    expect(plan.postgres.majors).toEqual(ALL_MAJORS);
    expect(plan.postgres.jobs.flatMap((job) => job.files)).toEqual(["tests/one.test.ts"]);
    expect(plan.redis).toEqual(["tests/two.test.ts"]);
    expect([plan.typecheck, plan.site, plan.pack]).toEqual([true, true, true]);
    expect(plan.test.flatMap((job) => job.files)).toEqual(selected(plan));
  });

  test("a pull request runs a server suite on one major, only when selected", () => {
    const suites = { postgres: ["tests/two.test.ts", "tests/three.test.ts"], redis: [] };
    const plan = planOf(memory(GRAPH), ["src/a/leaf.ts"], { suites });
    expect(plan.postgres.majors).toEqual([PR_MAJOR]);
    // three.test.ts is three steps away: a server suite follows a change at any depth.
    expect(plan.postgres.jobs.flatMap((job) => job.files)).toEqual([
      "tests/three.test.ts",
      "tests/two.test.ts",
    ]);
  });
});

describe("database suites", () => {
  const files = {
    ...GRAPH,
    "src/tables/test-helpers.ts": "export const db = 1;",
    "src/tables/core.ts": "export const core = 1;",
    "src/drivers/index.ts": 'export * from "./clock.ts";',
    "src/drivers/clock.ts": 'import { leaf } from "../a/far.ts"; export const clock = leaf;',
    "tests/db.test.ts":
      'import { db } from "../src/tables/test-helpers.ts"; import "../src/drivers/clock.ts"; db;',
    "tests/barrel-db.test.ts":
      'import "../src/drivers/index.ts"; import "../src/tables/test-helpers.ts";',
  };

  test("follow a change at any depth, still not through a barrel", () => {
    expect(selected(planOf(memory(files), ["src/a/leaf.ts"]))).toContain("tests/db.test.ts");
    expect(selected(planOf(memory(files), ["src/a/leaf.ts"]))).not.toContain(
      "tests/barrel-db.test.ts",
    );
  });

  test("all run when the database layer changed", () => {
    const plan = planOf(memory(files), ["src/tables/core.ts"]);
    expect(selected(plan)).toEqual(["tests/barrel-db.test.ts", "tests/db.test.ts"]);
    expect(plan.reach).toBeNull();
  });
});

describe("what reaches everything", () => {
  const reach = (files: Record<string, string>, base: Record<string, string>, changed: string) =>
    planOf(memory({ ...GRAPH, ...files }, base), [changed]).reach;

  test(".bun-version, bunfig.toml and the test preload", () => {
    expect(reach({}, {}, ".bun-version")).toBe(".bun-version changed");
    expect(reach({}, {}, "bunfig.toml")).toBe("bunfig.toml changed");
    const preload = {
      "bunfig.toml": '[test]\npreload = ["./src/reset.ts"]',
      "src/reset.ts": "export {};",
    };
    expect(reach(preload, {}, "src/reset.ts")).toBe("test preload changed: src/reset.ts");
  });

  test("a runtime dependency, but not a script or version edit", () => {
    const before = { "package.json": PACKAGE() };
    const change = (extra: object) =>
      reach({ "package.json": PACKAGE(extra) }, before, "package.json");
    expect(change({ dependencies: { a: "2" } })).toBe("runtime dependency changed: a");
    expect(change({ scripts: { x: "y" }, version: "2.0.0" })).toBeNull();
    expect(change({ devDependencies: { d: "1" } })).toBeNull();
  });

  test("a development dependency runs the tests that import it", () => {
    const tree = memory(
      {
        ...GRAPH,
        "tests/zod.test.ts": 'import { z } from "zod"; z;',
        "package.json": PACKAGE({ devDependencies: { zod: "2" } }),
      },
      { "package.json": PACKAGE({ devDependencies: { zod: "1" } }) },
    );
    const plan = planOf(tree, ["package.json"]);
    expect(plan.reach).toBeNull();
    expect(plan.picked["tests/zod.test.ts"]).toBe("1 step from zod");
    expect(plan.typecheck).toBe(true);
  });

  test("bun.lock: a transitive runtime package reaches all, a development one does not", () => {
    const files = { "package.json": PACKAGE({ devDependencies: { d: "1" } }) };
    const needs = { a: { dependencies: { deep: "*" } }, d: { dependencies: { tool: "*" } } };
    const lock = (deep: string, tool: string) => LOCK({ a: "1", d: "1", deep, tool }, needs);
    const base = { "bun.lock": lock("1", "1") };
    expect(reach({ ...files, "bun.lock": lock("2", "1") }, base, "bun.lock")).toBe(
      "runtime dependency changed: deep",
    );
    expect(reach({ ...files, "bun.lock": lock("1", "2") }, base, "bun.lock")).toBeNull();
    expect(reach({ ...files, "bun.lock": "{" }, base, "bun.lock")).toBe("cannot compare bun.lock");
  });
});

describe("this repository", () => {
  const tree = diskTree(null, ROOT);
  const real = async (changed: string[]) =>
    makePlan({
      tree,
      changed,
      suites: { postgres: await postgresSuiteFiles(ROOT), redis: await redisSuiteFiles(ROOT) },
    });

  // #188 failed on one word in a data file, caught by a text scan.
  test("a .psv data file still gets the text scans and the tests beside it", async () => {
    const plan = await real(["src/bench/search-relevance/testset/documents-ar.psv"]);
    const scripts = JSON.parse(tree.read("package.json")!) as { scripts: Record<string, string> };
    for (const scan of ALWAYS_SCANS) expect(scripts.scripts["gate:scan"]).toContain(scan);
    expect(tree.read(".github/workflows/ci.yml")).toContain("run: bun run gate:scan");
    expect(plan.why.lint).toContain("text scans");
    expect(selected(plan)).toContain("src/bench/search-relevance/metrics.test.ts");
    expect(plan.reach).toBeNull();
  });

  test("a workflow edit runs each job kind once", async () => {
    const plan = await real([".github/workflows/ci.yml"]);
    for (const file of WIRING.tests) expect(plan.picked[file]).toBeDefined();
    expect(plan.postgres.jobs.flatMap((job) => job.files)).toContain(
      "tests/postgres/wiring.test.ts",
    );
    expect(plan.redis).toContain("src/drivers/signal-compete.test.ts");
    expect([plan.site, plan.pack]).toEqual([true, true]);
    expect(plan.reach).toBeNull();
  });

  test("the site builds from what it imports outside its folder", async () => {
    expect((await real(["src/release/official-plugins.ts"])).site).toBe(true);
    expect((await real(["src/cli/ports.ts"])).site).toBe(false);
  });

  test("ignores what bunfig.toml ignores", () => {
    const { test: config } = Bun.TOML.parse(tree.read("bunfig.toml")!) as {
      test: { pathIgnorePatterns: string[] };
    };
    expect([...IGNORED]).toEqual(config.pathIgnorePatterns);
  });

  test("the input table names real tests and real files", () => {
    for (const entry of DATA_INPUTS) {
      for (const file of entry.tests) expect([file, isTestFile(file)]).toEqual([file, true]);
      for (const file of entry.tests) expect(tree.files).toContain(file);
      for (const pattern of entry.when) {
        const glob = new Bun.Glob(pattern);
        const hit = tree.files.some((file) => glob.match(file));
        expect([pattern, hit]).toEqual([pattern, true]);
      }
    }
    for (const file of Object.keys(NOT_AN_INPUT)) expect(tree.files).toContain(file);
  });

  test("every test that reads repo files is in the table or has a reason not to be", () => {
    const reads =
      /\b(?:readFileSync|readFile|readdirSync|readdir|cpSync|Bun\.file|Bun\.Glob)\b|"git",\s*"(?:grep|ls-files)"/;
    const leaves =
      /import\.meta\.(?:dir|dirname|url|path)[^;\n]*\.\.|process\.cwd\(\)|fileURLToPath|"git",\s*"(?:grep|ls-files)"/;
    const listed = new Set([
      ...DATA_INPUTS.flatMap((entry) => entry.tests),
      ...Object.keys(NOT_AN_INPUT),
      ...ALWAYS_SCANS,
      "scripts/ci/plan.test.ts",
    ]);
    const unlisted = tree.files.filter((file) => {
      if (!isTestFile(file) || listed.has(file)) return false;
      const source = tree.read(file)!;
      return reads.test(source) && leaves.test(source);
    });
    expect(unlisted).toEqual([]);
  });

  test("weights name files that exist", () => {
    const named = [...Object.keys(weights.test), ...Object.keys(weights.postgres)];
    expect(named.filter((file) => !tree.files.includes(file))).toEqual([]);
  });
});

describe("test jobs", () => {
  const files = diskTree(null, ROOT).files.filter(isTestFile);

  test("hold every file once, in order, with no empty job", () => {
    const jobs = packTests(files);
    expect(jobs.flatMap((job) => job.files)).toEqual([...files].sort());
    expect(jobs.length).toBeGreaterThan(1);
    expect(jobs.length).toBeLessThanOrEqual(TEST_PACKING.jobs);
    for (const job of jobs) expect(job.files.length).toBeGreaterThan(0);
  });

  test("open a second job only when one would be long", () => {
    const pack = (seconds: Record<string, number>) =>
      packTests(Object.keys(seconds), { ...TEST_PACKING, seconds }).map((job) => job.files);
    expect(pack({})).toEqual([]);
    expect(pack({ a: 1, b: 1 })).toEqual([["a", "b"]]);
    expect(pack({ a: 70, b: 70, c: 1 })).toEqual([["a"], ["b", "c"]]);
    expect(pack({ a: 500, b: 500 })).toEqual([["a"], ["b"]]);
  });
});

describe("ci:quick", () => {
  test("runs the plan and lists server suites it has no server for", () => {
    const suites = { postgres: ["tests/two.test.ts"], redis: ["tests/one.test.ts"] };
    const plan = planOf(memory(GRAPH), ["src/a/leaf.ts"], { suites });
    const bare = quickSteps(plan, {});
    expect(bare.steps.map((step) => step.label)).toContain("tests (2 files)");
    expect(bare.skipped.join("\n")).toContain(`${SERVER_URLS.postgres} is not set`);
    expect(bare.skipped.join("\n")).toContain(`${SERVER_URLS.redis} is not set`);
    const wired = quickSteps(plan, {
      [SERVER_URLS.postgres]: "postgres://x",
      [SERVER_URLS.redis]: "redis://x",
    });
    expect(wired.skipped.join("\n")).not.toContain("is not set");
  });
});
