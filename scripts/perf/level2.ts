#!/usr/bin/env bun
/**
 * perf-report Level 2 — runs only when a pull request touches a hot path listed
 * in PERF.md. Base and PR run the same bench on the same machine, in
 * interleaved paired rounds; the report gives the median and the spread.
 * Report-only: timing never fails a build.
 *
 * Usage: bun scripts/perf/level2.ts
 * Env:   PERF_BASE_SHA (required in CI), PERF_ROUNDS (default 5),
 *        PERF_CHANGED_FILES (newline list, overrides `git diff`, for local runs)
 */

import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseHotPaths, touchedHotPaths, type HotPath } from "./perf-md.ts";
import { interleave, median, spread } from "./stats.ts";
import { writeSummary } from "./summary.ts";
import { timingFlagged } from "./thresholds.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** One benchmark as read from mitata's JSON output. */
export interface BenchResult {
  readonly alias: string;
  readonly group: number;
  readonly baseline: boolean;
  /** Mean ns per iteration. */
  readonly avg: number;
}

/**
 * Read mitata's JSON (`format: { json }`).
 *
 * @param text - Output of one bench run
 */
export function parseMitata(text: string): BenchResult[] {
  const start = text.indexOf('{"layout"');
  const json = JSON.parse(start === -1 ? text : text.slice(start)) as {
    benchmarks: {
      alias: string;
      group: number | null;
      baseline: boolean;
      runs: { stats?: { avg: number } }[];
    }[];
  };
  const out: BenchResult[] = [];
  for (const bench of json.benchmarks) {
    const avg = bench.runs[0]?.stats?.avg;
    if (avg === undefined) continue;
    out.push({ alias: bench.alias, group: bench.group ?? 0, baseline: bench.baseline, avg });
  }
  return out;
}

/** Paired result for one benchmark alias. */
export interface PairedRow {
  readonly alias: string;
  readonly group: number;
  readonly base: readonly number[];
  readonly pr: readonly number[];
  /** Alias of the platform baseline in the same group, if any. */
  readonly baselineAlias?: string;
}

const ns = (value: number): string =>
  value >= 1000 ? `${(value / 1000).toFixed(2)} µs` : `${value.toFixed(1)} ns`;

/**
 * Level 2 table for one hot path.
 *
 * @param hotPath - The row of PERF.md that matched
 * @param matched - Changed files that matched it
 * @param rows - Paired samples per alias
 * @param rounds - Rounds per side
 */
export function formatLevel2Suite(
  hotPath: HotPath,
  matched: readonly string[],
  rows: readonly PairedRow[],
  rounds: number,
): string {
  const medianOf = (alias: string | undefined, side: "base" | "pr"): number | undefined => {
    const row = rows.find((candidate) => candidate.alias === alias);
    return row ? median(row[side]) : undefined;
  };
  const lines = [
    `### \`${hotPath.fn}\` · \`${hotPath.benchCommand}\``,
    "",
    `Touched: ${matched.map((file) => `\`${file}\``).join(", ")}. ${rounds} paired rounds per side, interleaved (base and PR alternate who goes first), same runner. Flag line: median slower by more than 5% (suite noise not measured yet, see PERF.md). Platform baseline: \`${hotPath.baseline}\`.`,
    "",
    "| Benchmark | Base median (min–max) | PR median (min–max) | Change | × baseline, base → PR | Flag |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    const baseMedian = median(row.base);
    const prMedian = median(row.pr);
    const change = (prMedian - baseMedian) / baseMedian;
    const b = spread(row.base);
    const p = spread(row.pr);
    const refBase = medianOf(row.baselineAlias, "base");
    const refPr = medianOf(row.baselineAlias, "pr");
    const ratio =
      row.baselineAlias && row.baselineAlias !== row.alias && refBase && refPr
        ? `${(baseMedian / refBase).toFixed(2)}× → ${(prMedian / refPr).toFixed(2)}×`
        : "—";
    lines.push(
      `| ${row.alias} | ${ns(baseMedian)} (${ns(b.min)}–${ns(b.max)}) | ${ns(prMedian)} (${ns(p.min)}–${ns(p.max)}) | ${change > 0 ? "+" : ""}${(change * 100).toFixed(1)}% | ${ratio} | ${timingFlagged(change) ? "⚑ slower" : "—"} |`,
    );
  }
  return lines.join("\n");
}

/**
 * Pair base and PR samples by alias.
 *
 * @param base - One result list per base round
 * @param pr - One result list per PR round
 */
export function pairRounds(
  base: readonly (readonly BenchResult[])[],
  pr: readonly (readonly BenchResult[])[],
): PairedRow[] {
  const first = pr[0] ?? [];
  return first.map((result) => {
    const reference = first.find((other) => other.group === result.group && other.baseline);
    return {
      alias: result.alias,
      group: result.group,
      base: base.map((round) => round.find((r) => r.alias === result.alias)?.avg ?? Number.NaN),
      pr: pr.map((round) => round.find((r) => r.alias === result.alias)?.avg ?? Number.NaN),
      ...(reference ? { baselineAlias: reference.alias } : {}),
    };
  });
}

function runBench(cwd: string, hotPath: HotPath): BenchResult[] {
  const result = Bun.spawnSync(["bun", hotPath.benchFile, "--json"], { cwd });
  if (result.exitCode !== 0) {
    throw new Error(`${hotPath.benchFile} failed in ${cwd}:\n${result.stderr.toString()}`);
  }
  return parseMitata(result.stdout.toString());
}

function git(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: ROOT });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

/**
 * Run Level 2 and return the markdown (also the skip notes).
 */
export async function level2(): Promise<string> {
  const head = ["## perf-report · Level 2", ""];
  const perfMd = Bun.file(resolve(ROOT, "PERF.md"));
  if (!(await perfMd.exists())) return [...head, "Skipped: no `PERF.md`."].join("\n");
  const hotPaths = parseHotPaths(await perfMd.text());
  if (hotPaths.length === 0) return [...head, "Skipped: `PERF.md` lists no hot path."].join("\n");

  const baseSha = process.env.PERF_BASE_SHA;
  const changed = process.env.PERF_CHANGED_FILES
    ? process.env.PERF_CHANGED_FILES.split("\n").filter(Boolean)
    : baseSha
      ? git(["diff", "--name-only", `${baseSha}...HEAD`])
          .split("\n")
          .filter(Boolean)
      : undefined;
  if (!changed) {
    return [...head, "Skipped: `PERF_BASE_SHA` is not set, so changed files are unknown."].join(
      "\n",
    );
  }

  const touched = touchedHotPaths(hotPaths, changed);
  const listed = hotPaths.map((h) => h.files.map((f) => `\`${f}\``).join(", ")).join("; ");
  if (touched.length === 0) {
    return [
      ...head,
      `Skipped: this pull request touches no hot path in \`PERF.md\` (${changed.length} changed files). Hot paths: ${listed}.`,
    ].join("\n");
  }
  if (!baseSha) return [...head, "Skipped: no base commit to compare against."].join("\n");

  const rounds = Math.max(1, Number(process.env.PERF_ROUNDS ?? 5));
  const tmp = mkdtempSync(join(tmpdir(), "oke-perf-base-"));
  const baseTree = join(tmp, "base");
  const out = [...head];
  try {
    git(["worktree", "add", "--detach", baseTree, baseSha]);
    symlinkSync(join(ROOT, "node_modules"), join(baseTree, "node_modules"), "dir");
    const benched = new Set<string>();
    for (const { hotPath, matched } of touched) {
      if (benched.has(hotPath.benchFile)) continue;
      benched.add(hotPath.benchFile);
      if (!existsSync(join(ROOT, hotPath.benchFile))) {
        out.push(`Skipped \`${hotPath.benchFile}\`: the file is not in this pull request.`, "");
        continue;
      }
      // The same bench file runs against both trees, so only the code under test differs.
      cpSync(join(ROOT, hotPath.benchFile), join(baseTree, hotPath.benchFile));
      const base: BenchResult[][] = [];
      const pr: BenchResult[][] = [];
      for (const side of interleave(rounds)) {
        (side === "base" ? base : pr).push(runBench(side === "base" ? baseTree : ROOT, hotPath));
      }
      out.push(formatLevel2Suite(hotPath, matched, pairRounds(base, pr), rounds), "");
    }
  } catch (error) {
    out.push(`Skipped: the bench could not run (${(error as Error).message.split("\n")[0]}).`);
  } finally {
    Bun.spawnSync(["git", "worktree", "remove", "--force", baseTree], { cwd: ROOT });
    rmSync(tmp, { recursive: true, force: true });
  }
  return out.join("\n");
}

if (import.meta.main) {
  writeSummary(await level2());
}
