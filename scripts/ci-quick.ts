#!/usr/bin/env bun
/**
 * Pre-PR check for a session or a laptop: the cheap half of CI, in minutes.
 *
 * Runs, in order: Bun version, lint, format, dependency check, Drizzle check, typecheck, and
 * the unit tests that cover what you changed (test files you touched, plus the
 * `*.test.ts` next to each source file you touched). The full suite, the
 * Postgres jobs, the gate and the site build stay in CI (or `bun run ci`).
 *
 * Usage:
 *   bun run ci:quick
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** Always run: the guards for the checks in this file. */
const ALWAYS_TESTS = ["scripts/check-deps.test.ts", "scripts/ci-test-shards.test.ts"];

/** Test files for the changed files: the file itself when it is a test, else its sibling `.test.ts`. */
export function testsFor(changed: readonly string[], exists: (p: string) => boolean): string[] {
  const out = new Set<string>(ALWAYS_TESTS.filter(exists));
  for (const file of changed) {
    if (!/\.tsx?$/.test(file) || file.endsWith(".d.ts")) continue;
    if (/\.test\.tsx?$/.test(file)) {
      if (!/\.live\.test\.|\.integration\.test\./.test(file) && exists(file)) out.add(file);
      continue;
    }
    if (/\.bench\.tsx?$/.test(file)) continue;
    const sibling = file.replace(/\.tsx?$/, ".test.ts");
    if (exists(sibling)) out.add(sibling);
  }
  return [...out].sort();
}

function sh(cmd: string[]): string {
  const r = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString() : "";
}

/** Files changed against the branch point with `origin/main`, plus uncommitted and untracked ones. */
function changedFiles(): string[] {
  const base = sh(["git", "merge-base", "HEAD", "origin/main"]).trim() || "HEAD";
  const files = new Set<string>();
  for (const out of [
    sh(["git", "diff", "--name-only", base]),
    sh(["git", "ls-files", "--others", "--exclude-standard"]),
  ]) {
    for (const f of out.split("\n")) if (f) files.add(f);
  }
  return [...files];
}

interface Step {
  readonly label: string;
  readonly command: readonly string[];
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

  const tests = testsFor(changedFiles(), (p) => existsSync(join(ROOT, p)));
  const steps: Step[] = [
    { label: "Lint", command: ["bun", "run", "lint"] },
    { label: "Format", command: ["bun", "run", "fmt:check"] },
    { label: "Dependencies", command: ["bun", "run", "deps:check"] },
    { label: "No Drizzle", command: ["bun", "run", "drizzle:check"] },
    { label: "Typecheck", command: ["bun", "run", "typecheck"] },
    { label: `Tests (${tests.length} files)`, command: ["bun", "test", ...tests] },
  ];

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
  console.log(
    `\nci:quick passed (${((performance.now() - started) / 1000).toFixed(0)}s). ` +
      "The full suite, Postgres jobs, gate and site build still run in CI.",
  );
}

if (import.meta.main) await main();
