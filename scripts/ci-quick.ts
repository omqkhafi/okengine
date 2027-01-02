#!/usr/bin/env bun
/**
 * Pre-PR check for a session or a laptop: the same plan as CI (`ci/plan.ts`),
 * from what you changed since `origin/main`, committed or not.
 *
 * Runs the Bun version check, lint, format, dependency check, Drizzle check,
 * the text scans, typecheck when the plan asks for it, and the planned test
 * files. A Postgres or Redis suite runs on a real server only when
 * `OKE_TEST_POSTGRES_URL` / `OKE_TEST_REDIS_URL` is set; otherwise it is listed
 * as skipped. The site build and the pack job are listed and left to CI.
 *
 * Usage:
 *   bun run ci:quick
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { changedSince, planDisk, POSTGRES_ONLY, type Plan } from "./ci/plan.ts";

const ROOT = join(import.meta.dir, "..");

/** The variables that point the server suites at a server. */
export const SERVER_URLS = {
  postgres: "OKE_TEST_POSTGRES_URL",
  redis: "OKE_TEST_REDIS_URL",
} as const;

export interface Step {
  readonly label: string;
  readonly command: readonly string[];
}

/** The steps of one run and the lines that say what was left out. */
export function quickSteps(
  plan: Plan,
  env: Readonly<Record<string, string | undefined>>,
): { steps: Step[]; skipped: string[] } {
  const skipped: string[] = [];
  const steps: Step[] = ["lint", "fmt:check", "deps:check", "drizzle:check", "gate:scan"].map(
    (script) => ({ label: script, command: ["bun", "run", script] }),
  );
  if (plan.typecheck) steps.push({ label: "typecheck", command: ["bun", "run", "typecheck"] });

  const has = (name: string) => Boolean(env[name]?.trim());
  const postgres = has(SERVER_URLS.postgres);
  const redis = has(SERVER_URLS.redis);
  const files = new Set(plan.test.flatMap((job) => job.files));
  // With a server, its suites join the one test run; the server-only ones need it.
  if (postgres) for (const file of plan.postgres.jobs.flatMap((job) => job.files)) files.add(file);
  if (redis) for (const file of plan.redis) files.add(file);
  if (!postgres) {
    for (const file of files) {
      if (POSTGRES_ONLY.some((dir) => file.startsWith(`${dir}/`))) files.delete(file);
    }
  }
  if (files.size > 0) {
    steps.push({
      label: `tests (${files.size} files)`,
      command: ["bun", "test", ...[...files].sort().map((file) => `./${file}`)],
    });
  }

  if (!postgres && plan.postgres.jobs.flatMap((job) => job.files).length > 0) {
    skipped.push(
      `Postgres suites skipped, ${SERVER_URLS.postgres} is not set:`,
      ...plan.postgres.jobs.flatMap((job) => job.files).map((file) => `  ${file}`),
    );
  }
  if (!redis && plan.redis.length > 0) {
    skipped.push(
      `Redis cases skipped, ${SERVER_URLS.redis} is not set:`,
      ...plan.redis.map((file) => `  ${file}`),
    );
  }
  if (plan.site) skipped.push(`Site build runs in CI (bun run site:build): ${plan.why.site}`);
  if (plan.pack) skipped.push(`Pack job runs in CI (bun run gate:pack): ${plan.why.pack}`);
  if (plan.starters) {
    skipped.push(`Starters job runs in CI (bun run check:starters): ${plan.why.starters}`);
  }
  return { steps, skipped };
}

async function main(): Promise<void> {
  const want = readFileSync(join(ROOT, ".bun-version"), "utf8").trim();
  if (Bun.version !== want) {
    console.error(
      `ci:quick needs Bun ${want} (.bun-version); this is Bun ${Bun.version}.\n` +
        `Install it: curl -fsSL https://bun.sh/install | bash -s "bun-v${want}"`,
    );
    process.exit(1);
  }

  const run = Bun.spawnSync(["git", "merge-base", "HEAD", "origin/main"], { cwd: ROOT });
  const base = run.exitCode === 0 ? run.stdout.toString().trim() : null;
  const plan = await planDisk({ base, changed: base === null ? null : changedSince(base) });
  if (plan.reach !== null) console.log(`Every test runs: ${plan.reach}`);
  const { steps, skipped } = quickSteps(plan, process.env);

  const started = performance.now();
  for (const [i, step] of steps.entries()) {
    console.log(`\n* [${i + 1}/${steps.length}] ${step.label}`);
    const t0 = performance.now();
    const code = await Bun.spawn([...step.command], {
      cwd: ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).exited;
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    if (code !== 0) {
      console.error(`\nfail ${step.label} (${secs}s). ci:quick stopped; CI would fail here too.`);
      process.exit(1);
    }
    console.log(`ok ${step.label} (${secs}s)`);
  }
  if (skipped.length > 0) console.log(`\n${skipped.join("\n")}`);
  console.log(`\nci:quick passed (${((performance.now() - started) / 1000).toFixed(0)}s).`);
}

if (import.meta.main) await main();
