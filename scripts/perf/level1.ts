#!/usr/bin/env bun
/**
 * perf-report Level 1 — every pull request. Report-only: always exits 0 unless
 * the script itself breaks.
 *
 * Reuses the budgets measurement (`measureAllBudgets`, one build per export
 * that yields gzip bytes and the build-graph module count) and reads
 * `budgets.json` as the stored baseline. Nothing is measured twice and no
 * package is rebuilt only to be reported on.
 *
 * Usage: bun scripts/perf/level1.ts   (env: PERF_BASE_SHA, PERF_JOB_START)
 */

import { resolve } from "node:path";
import {
  measureAllBudgets,
  type BudgetSample,
  type BudgetsSnapshot,
} from "../../src/release/measure.ts";
import { modulesFlagged, newDependencies } from "./thresholds.ts";
import { secondsSinceJobStart, writeSummary } from "./summary.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** The slice of package.json this report reads. */
export interface PackageFacts {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly sideEffects?: unknown;
  readonly bin?: unknown;
}

/** Everything the Level 1 report needs. */
export interface Level1Input {
  /** This pull request's measurement. */
  readonly snapshot: BudgetsSnapshot;
  /** Stored baseline (`budgets.json`), when present. */
  readonly stored?: BudgetsSnapshot;
  /** package.json of this pull request. */
  readonly pkg: PackageFacts;
  /** package.json of the base branch, when it could be read. */
  readonly basePkg?: PackageFacts;
  /** Seconds spent measuring. */
  readonly measureSeconds: number;
  /** Seconds since the job's first step, when known. */
  readonly jobSeconds?: number;
}

/** One row that moved past its flag line. */
export interface Level1Flag {
  readonly metric: string;
  readonly detail: string;
}

const kb = (bytes: number): string =>
  bytes >= 1024 ? `${(bytes / 1024).toFixed(2)} kB` : `${Math.round(bytes)} B`;
const signed = (n: number, unit: string): string => `${n > 0 ? "+" : ""}${n}${unit}`;
const fmt = (row: BudgetSample, value: number): string =>
  row.unit === "bytes" ? kb(value) : `${value.toFixed(3)} ms`;

/**
 * Pure flag computation, so it can be tested without a measurement.
 *
 * @param input - Snapshot, stored baseline and package facts
 */
export function level1Flags(input: Level1Input): Level1Flag[] {
  const stored = new Map((input.stored?.budgets ?? []).map((row) => [row.id, row]));
  const flags: Level1Flag[] = [];
  for (const row of input.snapshot.budgets) {
    const prior = stored.get(row.id);
    if (!row.ok) {
      flags.push({
        metric: row.label,
        detail: `over its hard cap: ${fmt(row, row.value)} ≥ ${fmt(row, row.limit)} (this one blocks, in the test shards)`,
      });
    }
    if (row.flagged && prior) {
      const growth = row.value - prior.value;
      flags.push({
        metric: row.label,
        detail: `${fmt(row, prior.value)} → ${fmt(row, row.value)} (${signed(Math.round((growth / prior.value) * 1000) / 10, "%")}) against budgets.json`,
      });
    }
    if (
      row.modules !== undefined &&
      prior?.modules !== undefined &&
      modulesFlagged(prior.modules, row.modules)
    ) {
      flags.push({
        metric: `${row.label} (build-graph modules)`,
        detail: `${prior.modules} → ${row.modules} (${signed(row.modules - prior.modules, "")})`,
      });
    }
  }
  if (input.basePkg) {
    const added = newDependencies(input.basePkg.dependencies ?? {}, input.pkg.dependencies ?? {});
    for (const name of added) {
      flags.push({
        metric: "New runtime dependency",
        detail: `\`${name}\` is in \`dependencies\` and not on the base branch`,
      });
    }
  }
  return flags;
}

/**
 * Level 1 markdown for the job summary.
 *
 * @param input - Snapshot, stored baseline and package facts
 */
export function formatLevel1(input: Level1Input): string {
  const flags = level1Flags(input);
  const stored = new Map((input.stored?.budgets ?? []).map((row) => [row.id, row]));
  const lines: string[] = ["## perf-report · Level 1", ""];
  lines.push(
    "Report-only. Nothing in this job blocks a merge; the absolute caps are enforced in the test shards.",
    "",
  );
  lines.push(
    `**Level 1 time:** measurement ${input.measureSeconds.toFixed(1)} s` +
      (input.jobSeconds !== undefined
        ? `, job so far ${input.jobSeconds} s (checkout and install included; target about 60 s)`
        : " (job time not available outside CI)"),
    "",
  );

  lines.push(flags.length === 0 ? "### Flags\n\nNone." : "### Flags");
  if (flags.length > 0) {
    lines.push("", "| Metric | Detail |", "| --- | --- |");
    for (const flag of flags) lines.push(`| ${flag.metric} | ${flag.detail} |`);
  }
  lines.push(
    "",
    `Baseline: \`budgets.json\` (v${input.stored?.version ?? "none"}, measured ${input.stored?.measuredAt ?? "never"}). It is refreshed at release, so rows can move for work already merged. Thresholds: PERF.md.`,
    "",
  );

  const core = input.snapshot.budgets.filter((row) => row.group === "core");
  lines.push(
    "### Core",
    "",
    "| Metric | Now | Stored | Cap | Status |",
    "| --- | --- | --- | --- | --- |",
  );
  for (const row of core) {
    const prior = stored.get(row.id);
    const status = !row.ok ? "**over cap**" : row.flagged ? "flag" : "ok";
    lines.push(
      `| ${row.label} | ${fmt(row, row.value)} | ${prior ? fmt(row, prior.value) : "—"} | ${row.gate === "report" ? "—" : fmt(row, row.limit)} | ${status} |`,
    );
  }

  const published = input.snapshot.budgets.filter((row) => row.group !== "core");
  const moved = published.filter((row) => {
    const prior = stored.get(row.id);
    return !!prior && row.value !== prior.value;
  });
  lines.push(
    "",
    `### Size and build-graph modules per export`,
    "",
    `Gzip bytes and build-graph module count (Bun metafile inputs for one bundled export; not what loads at runtime). ${published.length} entries measured, ${moved.length} differ from \`budgets.json\`.`,
    "",
    "<details><summary>All entries</summary>",
    "",
    "| Export | Group | Gzip | Δ stored | Modules | Δ stored |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const row of published) {
    const prior = stored.get(row.id);
    const growth = prior ? row.value - prior.value : undefined;
    const bytesMark = row.flagged ? " ⚑" : "";
    const modulesDelta =
      row.modules !== undefined && prior?.modules !== undefined
        ? signed(row.modules - prior.modules, "") +
          (modulesFlagged(prior.modules, row.modules) ? " ⚑" : "")
        : "no stored count";
    lines.push(
      `| ${row.label} | ${row.group} | ${kb(row.value)} | ${growth === undefined ? "new" : signed(growth, " B") + bytesMark} | ${row.modules ?? "—"} | ${modulesDelta} |`,
    );
  }
  lines.push("", "</details>", "");

  const deps = Object.keys(input.pkg.dependencies ?? {}).sort();
  const peers = Object.keys(input.pkg.peerDependencies ?? {}).length;
  const optional = Object.keys(input.pkg.optionalDependencies ?? {}).length;
  const subpaths = Object.keys(input.pkg.exports ?? {}).length;
  lines.push(
    "### Dependencies and package shape",
    "",
    `- Runtime \`dependencies\` (${deps.length}): ${deps.map((d) => `\`${d}\``).join(", ") || "none"}`,
    `- New against the base branch: ${
      input.basePkg
        ? newDependencies(input.basePkg.dependencies ?? {}, input.pkg.dependencies ?? {})
            .map((d) => `\`${d}\``)
            .join(", ") || "none"
        : "not checked (base package.json unavailable)"
    }`,
    `- Peer dependencies: ${peers}, optional: ${optional}`,
    `- Subpath exports: ${subpaths}; \`sideEffects\`: \`${JSON.stringify(input.pkg.sideEffects)}\`; \`bin\`: ${input.pkg.bin ? "yes" : "no"}`,
    "- Tarball contents and the packed-install check run in the blocking `gate` job; this job does not rebuild `dist/` to report it.",
  );
  return lines.join("\n");
}

async function readJson<T>(path: string): Promise<T | undefined> {
  const file = Bun.file(path);
  return (await file.exists()) ? ((await file.json()) as T) : undefined;
}

async function basePackage(): Promise<PackageFacts | undefined> {
  const sha = process.env.PERF_BASE_SHA;
  if (!sha) return undefined;
  const result = Bun.spawnSync(["git", "show", `${sha}:package.json`], { cwd: ROOT });
  if (result.exitCode !== 0) return undefined;
  return JSON.parse(result.stdout.toString()) as PackageFacts;
}

if (import.meta.main) {
  // Read the stored baseline before measuring: measureAllBudgets only reads it, never writes.
  const stored = await readJson<BudgetsSnapshot>(resolve(ROOT, "budgets.json"));
  const started = performance.now();
  const snapshot = await measureAllBudgets();
  const measureSeconds = (performance.now() - started) / 1000;
  const pkg = (await readJson<PackageFacts>(resolve(ROOT, "package.json"))) ?? {};
  const basePkg = await basePackage();
  writeSummary(
    formatLevel1({
      snapshot,
      ...(stored ? { stored } : {}),
      pkg,
      ...(basePkg ? { basePkg } : {}),
      measureSeconds,
      ...(secondsSinceJobStart() !== undefined ? { jobSeconds: secondsSinceJobStart()! } : {}),
    }),
  );
}
