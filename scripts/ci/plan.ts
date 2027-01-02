#!/usr/bin/env bun
/**
 * Plans what CI runs. A pull request runs what its changed files need. A tag
 * (`release.yml` calls `ci.yml`) and a run by hand run everything.
 *
 * Test files a pull request runs:
 *   - changed test files, and the tests beside a changed source file
 *   - tests that import a changed file within two steps, not passing through a
 *     barrel (`index.ts`, an entry file) or a shared test helper
 *   - database suites (a server, PGlite or the test app) at any depth, and all of
 *     them when the database layer changed
 *   - tests that read repo files as data, from the table in `inputs.ts`
 *
 * Everything in the test plan runs, on one PostgreSQL major, only when a change
 * reaches everything: `.bun-version`, `bunfig.toml`, the test preload, or a
 * runtime dependency. A diff that cannot be read and a source file outside the
 * known folders do the same, and say so.
 *
 *   bun scripts/ci/plan.ts                      in Actions: plans from the event
 *   bun scripts/ci/plan.ts --base origin/main   plans from the diff against a ref
 *   bun scripts/ci/plan.ts <file>...            plans from a list of files
 */

import { appendFileSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { parseHotPaths, touchedHotPaths } from "../perf/perf-md.ts";
import { postgresSuiteFiles } from "../postgres-suites.ts";
import { redisSuiteFiles } from "../redis-suites.ts";
import { dependencyChange } from "./deps.ts";
import { buildGraph, CODE, packageNode, type Graph, type Tree } from "./graph.ts";
import {
  ALWAYS_SCANS,
  DATA_INPUTS,
  DATABASE_HELPERS,
  DATABASE_LAYER,
  DATABASE_TEST,
  PACK_INPUTS,
  PACK_PROVES,
  SITE_INPUTS,
  STARTER_INPUTS,
  WIRING,
} from "./inputs.ts";
import weights from "./weights.json" with { type: "json" };

/** Every supported major. A pull request runs {@link PR_MAJOR} alone. */
export const ALL_MAJORS: readonly number[] = [15, 16, 17, 18, 19];
export const PR_MAJOR = 18;

/** How many seconds of tests one job holds before the plan opens another, and the most jobs. */
export interface Packing {
  readonly seconds: Readonly<Record<string, number>>;
  /** Seconds of a file `seconds` does not name. */
  readonly fallback: number;
  readonly perJob: number;
  readonly jobs: number;
}

export const TEST_PACKING: Packing = {
  seconds: weights.test,
  fallback: 0.1,
  perJob: 80,
  jobs: 4,
};
/** The suites are the longest jobs of a run, so a second job per major pays for itself. */
export const POSTGRES_PACKING: Packing = {
  seconds: weights.postgres,
  fallback: 1,
  perJob: 90,
  jobs: 2,
};

/** Tests only the postgres job runs: they fail where `CI` is set and no server is wired. */
export const POSTGRES_ONLY: readonly string[] = ["tests/postgres"];

/** Mirrors `pathIgnorePatterns` in bunfig.toml; `plan.test.ts` compares the two. */
export const IGNORED: readonly string[] = [
  "**/*.live.test.ts",
  "tests/console/**",
  "packages/create-oke/templates/**",
  "examples/**",
  "site/**",
];

const TEST = /(?:\.|_)(?:test|spec)\.(?:ts|tsx|js|jsx)$/;
const BARREL = /(?:^|\/)index\.tsx?$|^src\/(?:full|http|testing)\.ts$|^src\/[a-z0-9-]+-entry\.ts$/;
const HELPER = /(?:^|\/)(?:[\w-]+[.-])?(?:test-)?helpers?\.tsx?$/;
const FIXTURE_DIRS = /^(?:fixtures?|__fixtures__|testset|goldens?)$/;
/** Source folders the planner knows. Code anywhere else runs the whole plan. */
const KNOWN_SOURCE =
  /^(?:src|scripts|packages|tests|site|examples)\/|^[\w.-]+\.config\.(?:ts|js|mjs)$/;

const globs = (patterns: readonly string[]) => {
  const list = patterns.map((pattern) => new Bun.Glob(pattern));
  return (path: string) => list.some((glob) => glob.match(path));
};
const ignored = globs(IGNORED);
const packInput = globs(PACK_INPUTS);
const siteInput = globs(SITE_INPUTS);
const starterInput = globs(STARTER_INPUTS);
const scans = new Set(ALWAYS_SCANS);

/** @param path - Repo-relative path */
export const isTestFile = (path: string): boolean => TEST.test(path) && !ignored(path);

/** Source that ships in a package: what a release publishes. */
export const isShipped = (path: string): boolean =>
  /^(?:src|packages\/create-oke\/src)\//.test(path) &&
  !path.startsWith("src/bench/") &&
  !/(?:^|\/)fixtures?\//.test(path) &&
  !/\.(?:test|spec|bench)\.tsx?$/.test(path);

const isBarrel = (path: string): boolean => BARREL.test(path);
const isHelper = (path: string): boolean => HELPER.test(path) && !TEST.test(path);

export interface TestJob {
  readonly name: string;
  readonly files: readonly string[];
}

export interface Plan {
  /** A tag or a run by hand: why, else `null`. */
  readonly full: string | null;
  /** Why a pull request runs every test, else `null`. */
  readonly reach: string | null;
  readonly typecheck: boolean;
  readonly test: readonly TestJob[];
  /** Each major runs each job. No jobs: nothing starts. */
  readonly postgres: { readonly majors: readonly number[]; readonly jobs: readonly TestJob[] };
  readonly redis: readonly string[];
  readonly site: boolean;
  readonly pack: boolean;
  /** The starters job (`check:starters`). */
  readonly starters: boolean;
  /** perf-report Level 1 (size and dependencies). */
  readonly perfSize: boolean;
  /** A PERF.md hot path changed, so Level 2 has something to measure. */
  readonly perfBench: boolean;
  /** Job → why it runs or why it is skipped. */
  readonly why: Readonly<Record<string, string>>;
  /** Selected test file → the first reason that picked it. */
  readonly picked: Readonly<Record<string, string>>;
  readonly notes: readonly string[];
}

export interface PlanInput {
  readonly tree: Tree;
  /** Changed files (both sides of a rename), or `null` when the diff could not be read. */
  readonly changed: readonly string[] | null;
  /** Set for a tag or a run by hand. */
  readonly full?: string;
  /** Files that need a server, from the suite scripts. */
  readonly suites: { readonly postgres: readonly string[]; readonly redis: readonly string[] };
}

/** Contiguous slices of the sorted list, balanced by weight: the order `bun test` already runs in. */
export function packTests(files: readonly string[], packing: Packing = TEST_PACKING): TestJob[] {
  const sorted = [...files].sort();
  const weight = (file: string) => packing.seconds[file] ?? packing.fallback;
  let left = sorted.reduce((sum, file) => sum + weight(file), 0);
  const count = Math.min(packing.jobs, Math.ceil(left / packing.perJob), sorted.length);
  const jobs: TestJob[] = [];
  let next = 0;
  for (let job = 0; job < count; job++) {
    const share = left / (count - job);
    const slice: string[] = [];
    let held = 0;
    // Leave one file for each job still to come; the last job takes the rest.
    while (next < sorted.length - (count - job - 1)) {
      const size = weight(sorted[next]!);
      if (slice.length > 0 && job < count - 1 && held + size / 2 > share) break;
      slice.push(sorted[next++]!);
      held += size;
    }
    left -= held;
    jobs.push({ name: `${job + 1} of ${count}`, files: slice });
  }
  return jobs;
}

/** Tests named after a source file, in its folder: `x.ts` → `x.test.ts`, `x.postgres.test.ts`. */
function siblings(path: string, tests: ReadonlySet<string>): string[] {
  if (!CODE.test(path) || TEST.test(path)) return [];
  const stem = basename(path).replace(CODE, "");
  // An index file names its folder, not a test.
  if (stem === "index") return [];
  const prefix = `${dirname(path)}/${stem}.`;
  return [...tests].filter((test) => test.startsWith(prefix));
}

/** Tests beside a changed data file, or beside the fixture folder that holds it. */
function beside(path: string, tests: ReadonlySet<string>): string[] {
  if (CODE.test(path) || !/^(?:src|scripts|packages|tests)\//.test(path)) return [];
  let folder = dirname(path);
  while (FIXTURE_DIRS.test(basename(folder))) folder = dirname(folder);
  return [...tests].filter((test) => dirname(test) === folder);
}

/** A node the two steps may pass: not a barrel, not a shared test helper. */
const direct = (path: string): boolean => !isBarrel(path) && !isHelper(path);

/**
 * Tests that depend on `seed`.
 *
 * @param depth - Steps to follow
 * @param passes - Files that are followed to their own importers
 */
export function dependents(
  graph: Graph,
  seed: string,
  depth: number,
  passes: (path: string) => boolean = direct,
): { test: string; step: number }[] {
  const found: { test: string; step: number }[] = [];
  const seen = new Set([seed]);
  let frontier = [seed];
  for (let step = 1; step <= depth && frontier.length > 0; step++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const user of graph.users.get(node) ?? []) {
        if (seen.has(user)) continue;
        seen.add(user);
        if (TEST.test(user)) found.push({ test: user, step });
        else if (passes(user)) next.push(user);
      }
    }
    frontier = next;
  }
  return found;
}

/** The tests that boot a database, see `DATABASE_TEST` in `inputs.ts`. */
function databaseSuites(
  graph: Graph,
  tree: Tree,
  tests: ReadonlySet<string>,
  servers: readonly string[],
): Set<string> {
  const found = new Set(servers.filter((file) => tests.has(file)));
  for (const helper of DATABASE_HELPERS) {
    for (const { test } of dependents(graph, helper, Number.POSITIVE_INFINITY, isHelper)) {
      found.add(test);
    }
  }
  for (const test of tests) if (DATABASE_TEST.test(tree.read(test)!)) found.add(test);
  return found;
}

/**
 * The plan for a change.
 *
 * @param input - Tree, changed files and server suites
 */
export function makePlan(input: PlanInput): Plan {
  const { tree, suites } = input;
  const all = tree.files.filter(isTestFile);
  const tests = new Set(all.filter((file) => !scans.has(file)));
  const postgresSet = new Set(suites.postgres);
  const redisSet = new Set(suites.redis);
  const serverOnly = (file: string) => POSTGRES_ONLY.some((dir) => file.startsWith(`${dir}/`));

  const picked: Record<string, string> = {};
  const pick = (test: string, why: string) => {
    if (tests.has(test)) picked[test] ??= why;
  };
  const notes: string[] = [];
  let reach: string | null = null;
  const reachAll = (why: string) => {
    reach ??= why;
  };

  let typecheck = false;
  let site = "";
  let pack = "";
  let starters = "";
  let perfSize = "";
  let perfBench = false;
  const changed = input.changed ?? [];

  if (input.full !== undefined) {
    reach = input.full;
    typecheck = true;
    site = pack = starters = input.full;
  } else if (input.changed === null) {
    reachAll("the diff could not be computed");
    typecheck = true;
    site = pack = starters = perfSize = "the diff could not be computed";
  }

  if (input.full === undefined && input.changed !== null) {
    const preload = preloadFiles(tree);
    const deps = dependencyChange(tree, changed);
    const gone = changed.filter((file) => tree.read(file) === undefined);
    const graph = buildGraph(tree, gone);
    const database = databaseSuites(graph, tree, tests, [...suites.postgres, ...suites.redis]);

    if (deps.runtime.length > 0) reachAll(`runtime dependency changed: ${deps.runtime.join(", ")}`);
    if (deps.unreadable.length > 0) reachAll(`cannot compare ${deps.unreadable.join(", ")}`);
    if (deps.runtime.length > 0 || deps.dev.length > 0 || deps.site.length > 0) {
      typecheck = true;
    }
    if (deps.runtime.length > 0 || deps.dev.length > 0) {
      pack = perfSize = "dependencies changed";
    }
    if (deps.site.length > 0 || deps.runtime.length > 0) site = "dependencies changed";

    /** A node of the graph changed: a file, or an installed package. */
    const follow = (seed: string, label: string) => {
      const near = dependents(graph, seed, 2);
      for (const { test, step } of near) pick(test, `${step} step from ${label}`);
      const booted = dependents(
        graph,
        seed,
        Number.POSITIVE_INFINITY,
        (path) => !isBarrel(path),
      ).filter(({ test }) => database.has(test));
      for (const { test } of booted) pick(test, `database suite that reaches ${label}`);
      return near.length + booted.length;
    };

    for (const name of deps.dev) {
      if (follow(packageNode(name), name) === 0) {
        notes.push(`No test imports ${name} within two steps.`);
      }
    }

    for (const file of changed) {
      const present = tree.read(file) !== undefined;
      if (file === ".bun-version") reachAll(".bun-version changed");
      if (file === "bunfig.toml") reachAll("bunfig.toml changed");
      if (preload.has(file)) reachAll(`test preload changed: ${file}`);

      if (packInput(file) || isShipped(file)) pack ||= `${file} changed`;
      if (siteInput(file)) site ||= `${file} changed`;
      if (starterInput(file)) starters ||= `${file} changed`;
      if (isShipped(file)) perfSize ||= "shipped source changed";
      if (/\.(?:ts|tsx)$/.test(file) || /(?:^|\/)tsconfig[\w.]*\.json$|^turbo\.json$/.test(file)) {
        typecheck = true;
      }
      // A JSON file that code imports is typed by its content.
      if (file.endsWith(".json") && [...(graph.users.get(file) ?? [])].some((u) => CODE.test(u))) {
        typecheck = true;
      }

      if (TEST.test(file)) {
        if (present) pick(file, "changed");
        continue;
      }
      if (CODE.test(file) && !KNOWN_SOURCE.test(file)) {
        reachAll(`unknown source file: ${file}`);
        continue;
      }
      let found = 0;
      if (DATABASE_LAYER.test(file)) {
        for (const test of database) pick(test, `database layer changed: ${file}`);
        found += database.size;
      }
      for (const test of siblings(file, tests)) {
        pick(test, `beside ${file}`);
        found++;
      }
      for (const test of beside(file, tests)) {
        pick(test, `beside ${file}`);
        found++;
      }
      // package.json and bun.lock are compared by content above, not by who names them.
      if (!/(?:^|\/)package\.json$|^bun\.lock$/.test(file)) found += follow(file, file);

      // Shipped code with no test close by: take the nearest ones further out.
      if (found === 0 && present && CODE.test(file) && isShipped(file) && !graph.typesOnly(file)) {
        const far = nearest(graph, file);
        if (far.length > 0) {
          for (const test of far) pick(test, `nearest to ${file}`);
        } else if (isBarrel(file) || PACK_PROVES.includes(file)) {
          notes.push(`No test reaches ${file}: the pack job builds and imports it.`);
        } else if (!file.startsWith("src/console/ui-next/")) {
          reachAll(`no test reaches ${file}`);
        }
      }
    }

    for (const entry of DATA_INPUTS) {
      const matches = globs(entry.when);
      const hit = changed.find(matches);
      if (hit !== undefined) for (const test of entry.tests) pick(test, `reads ${hit}`);
    }

    // The site also builds from what it imports outside its own folder.
    if (!site) {
      const hit = changed.find((file) => reachesSite(graph, file));
      if (hit !== undefined) site = `the site imports ${hit}`;
    }

    const hot = tree.read("PERF.md");
    if (hot !== undefined && touchedHotPaths(parseHotPaths(hot), changed).length > 0) {
      perfBench = true;
    }

    const wiring = changed.find((file) => (WIRING.when as readonly string[]).includes(file));
    if (wiring !== undefined) {
      for (const test of WIRING.tests) pick(test, `runs each job kind once after ${wiring}`);
      site ||= `${wiring} changed`;
      pack ||= `${wiring} changed`;
    }
  }

  if (reach !== null) for (const test of tests) picked[test] ??= reach;

  const chosen = Object.keys(picked).sort();
  const majors = input.full === undefined ? [PR_MAJOR] : ALL_MAJORS;
  const postgres = chosen.filter((file) => postgresSet.has(file));
  const redis = chosen.filter((file) => redisSet.has(file));
  // A server suite also runs here, without the server: some cases use a fake or PGlite instead.
  const test = packTests(chosen.filter((file) => !serverOnly(file)));

  const why: Record<string, string> = {
    lint: "always: lint, format, dependency and Drizzle checks, text scans",
    typecheck: typecheck
      ? "TypeScript, tsconfig or dependencies changed"
      : "no typed input changed",
    test: test.length > 0 ? `${count(test)} test files` : "no test reads this change",
    postgres: postgres.length > 0 ? `${postgres.length} suites` : "no selected test needs a server",
    redis: redis.length > 0 ? `${redis.length} suites` : "no selected test needs Redis",
    site: site || "nothing the site builds from changed",
    pack: pack || "no tarball input changed",
    starters: starters || "nothing a new app is made from changed",
    "perf-report":
      input.full !== undefined
        ? "pull requests only"
        : perfSize || (perfBench ? "a PERF.md hot path changed" : "no shipped source changed"),
  };

  return {
    full: input.full ?? null,
    reach: input.full === undefined ? reach : null,
    typecheck,
    test,
    postgres: {
      majors: postgres.length > 0 ? majors : [],
      jobs: packTests(postgres, POSTGRES_PACKING),
    },
    redis,
    site: site !== "",
    pack: pack !== "",
    starters: starters !== "",
    perfSize: perfSize !== "",
    perfBench,
    why,
    picked,
    notes,
  };
}

const count = (jobs: readonly TestJob[]) => jobs.reduce((n, job) => n + job.files.length, 0);

/** The closest tests at any depth, past barrels only when nothing else reaches them. */
function nearest(graph: Graph, file: string): string[] {
  for (const passes of [direct, () => true]) {
    const found = dependents(graph, file, Number.POSITIVE_INFINITY, passes);
    if (found.length === 0) continue;
    const step = Math.min(...found.map((hit) => hit.step));
    return found.filter((hit) => hit.step === step).map((hit) => hit.test);
  }
  return [];
}

/** True when something under `site/` imports `file`, at any depth. */
function reachesSite(graph: Graph, file: string): boolean {
  const seen = new Set([file]);
  const queue = [file];
  for (const node of queue) {
    for (const user of graph.users.get(node) ?? []) {
      if (seen.has(user) || TEST.test(user)) continue;
      if (user.startsWith("site/") && !user.startsWith("site/scripts/")) return true;
      seen.add(user);
      queue.push(user);
    }
  }
  return false;
}

function preloadFiles(tree: Tree): Set<string> {
  const text = tree.read("bunfig.toml");
  if (text === undefined) return new Set();
  const { test } = Bun.TOML.parse(text) as { test?: { preload?: string | string[] } };
  const list = [test?.preload ?? []].flat();
  return new Set(list.map((path) => join(".", path)));
}

// ── Outputs ────────────────────────────────────────────────────────────────

/** The `$GITHUB_OUTPUT` lines the jobs of ci.yml read. */
export function outputs(plan: Plan): string {
  const values: Record<string, unknown> = {
    typecheck: plan.typecheck,
    test: plan.test.map((job) => ({ name: job.name, files: job.files.join("\n") })),
    postgres: plan.postgres.majors.flatMap((major) =>
      plan.postgres.jobs.map((job) => ({
        major,
        part: plan.postgres.jobs.length > 1 ? ` · ${job.name}` : "",
        files: job.files.join("\n"),
      })),
    ),
    redis: plan.redis.length > 0,
    redis_files: plan.redis.join(" "),
    site: plan.site,
    pack: plan.pack,
    starters: plan.starters,
    perf: plan.full === null && (plan.perfSize || plan.perfBench),
    perf_size: plan.perfSize,
  };
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}\n`)
    .join("");
}

/** The job summary of `changes`: what runs, what is skipped, and why. */
export function summary(plan: Plan): string {
  const runs: Record<string, boolean> = {
    lint: true,
    typecheck: plan.typecheck,
    test: plan.test.length > 0,
    postgres: plan.postgres.jobs.length > 0,
    redis: plan.redis.length > 0,
    site: plan.site,
    pack: plan.pack,
    starters: plan.starters,
    "perf-report": plan.full === null && (plan.perfSize || plan.perfBench),
  };
  const lines = ["## CI plan", ""];
  if (plan.full !== null) lines.push(`**Full run:** ${plan.full}`, "");
  if (plan.reach !== null) lines.push(`**Every test runs:** ${plan.reach}`, "");
  lines.push("| Job | | Why |", "| --- | --- | --- |");
  for (const [job, on] of Object.entries(runs)) {
    lines.push(`| ${job} | ${on ? "runs" : "skipped"} | ${plan.why[job]} |`);
  }
  if (plan.postgres.jobs.length > 0) {
    lines.push("", `PostgreSQL ${plan.postgres.majors.join(", ")}.`);
  }
  lines.push(...plan.notes.map((note) => `\n${note}`));
  const files = Object.entries(plan.picked);
  if (files.length > 0 && plan.full === null && plan.reach === null) {
    lines.push("", `<details><summary>${files.length} test files and why</summary>`, "");
    for (const [file, why] of files.sort()) lines.push(`- \`${file}\`: ${why}`);
    lines.push("", "</details>");
  }
  return `${lines.join("\n")}\n`;
}

// ── Command line ───────────────────────────────────────────────────────────

const ROOT = join(import.meta.dir, "../..");

function git(args: readonly string[], root: string): string | null {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString() : null;
}

/**
 * The working tree, compared with `base`.
 *
 * @param base - Ref the change is measured from
 */
export function diskTree(base: string | null, root: string = ROOT): Tree {
  const list = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root) ?? "";
  const read = (path: string) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  };
  return {
    // The index still lists a deleted file until it is staged.
    files: list.split("\0").filter((path) => path && read(path) !== undefined),
    read,
    readBase: (path) =>
      base === null ? undefined : (git(["show", `${base}:${path}`], root) ?? undefined),
  };
}

/** Files changed between `base` and the working tree, `null` when git cannot say. */
export function changedSince(base: string, root: string = ROOT): string[] | null {
  const diff = git(["diff", "--no-renames", "--name-only", "-z", base], root);
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"], root);
  if (diff === null || untracked === null) return null;
  return [...new Set(`${diff}${untracked}`.split("\0").filter(Boolean))];
}

/**
 * Plan the checkout.
 *
 * @param base - Ref to compare with, `null` when there is none
 */
export async function planDisk(options: {
  readonly base: string | null;
  readonly changed: readonly string[] | null;
  readonly full?: string;
  readonly root?: string;
}): Promise<Plan> {
  const root = options.root ?? ROOT;
  const [postgres, redis] = await Promise.all([postgresSuiteFiles(root), redisSuiteFiles(root)]);
  return makePlan({
    tree: diskTree(options.base, root),
    changed: options.changed,
    ...(options.full === undefined ? {} : { full: options.full }),
    suites: { postgres, redis },
  });
}

/** What the Actions event asks for. */
function fromEvent(): { base: string | null; changed: string[] | null; full?: string } {
  const event = process.env.GITHUB_EVENT_NAME;
  if (event !== "pull_request") {
    const reason = process.env.CI_REASON?.trim();
    return {
      base: null,
      changed: null,
      full: reason ? `run by hand: ${reason}` : `release run (${process.env.GITHUB_REF_NAME})`,
    };
  }
  // The pull request merge commit: its first parent is the base branch.
  const merge = git(["rev-parse", "--verify", "HEAD^2"], ROOT) !== null;
  return { base: "HEAD^1", changed: merge ? changedSince("HEAD^1") : null };
}

async function main(args: readonly string[]): Promise<void> {
  let request: { base: string | null; changed: readonly string[] | null; full?: string };
  if (args[0] === "--base") {
    request = { base: args[1]!, changed: changedSince(args[1]!) };
  } else if (args.length > 0) {
    request = { base: "origin/main", changed: args };
  } else if (process.env.GITHUB_ACTIONS === "true") {
    request = fromEvent();
  } else {
    request = { base: "origin/main", changed: changedSince("origin/main") };
  }
  const plan = await planDisk(request);
  const out = process.env.GITHUB_OUTPUT;
  if (out) appendFileSync(out, outputs(plan));
  const page = process.env.GITHUB_STEP_SUMMARY;
  if (page) appendFileSync(page, summary(plan));
  console.log(summary(plan));
}

if (import.meta.main) await main(process.argv.slice(2));
