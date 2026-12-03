/**
 * Bench artifact writer — every benchmark emits a uniform, disclaimer-stamped
 * JSON artifact into `src/bench/results/` (gitignored).
 *
 * These numbers are for regression trend analysis on this hardware — not
 * production SLA targets. Kernel scheduler, TCP stack and allocator differ
 * between machines.
 */

import { arch, cpus, platform, release, totalmem } from "node:os";

export interface BenchArtifact {
  readonly group: string;
  readonly hardware: string;
  readonly disclaimer: string;
  readonly command: string;
  readonly metrics: Record<string, number>;
  readonly issues: string[];
  readonly fixes: string[];
  readonly remeasured: null | { metrics: Record<string, number>; rerunScope?: string };
  /** Anything a flat `metrics` map cannot carry: lists, tables, the method used. */
  readonly details?: Record<string, unknown>;
}

/** The machine the bench runs on, as stamped into every artifact. */
export interface MachineInfo {
  readonly cpu: string;
  readonly cores: number;
  readonly memoryGb: number;
  readonly os: string;
  readonly bun: string;
}

/** Read the host's CPU, core count, memory, OS and Bun version. */
export function machineInfo(): MachineInfo {
  const cores = cpus();
  return {
    cpu: cores[0]?.model.trim() ?? "unknown cpu",
    cores: cores.length,
    memoryGb: Math.round(totalmem() / 1024 ** 3),
    os: `${platform()} ${release()} ${arch()}`,
    bun: Bun.version,
  };
}

const MACHINE = machineInfo();

/** One-line machine description stamped into every artifact. */
export const HARDWARE = `${MACHINE.cpu}, ${MACHINE.cores} cores, ${MACHINE.memoryGb}GB, ${MACHINE.os}`;

export const DISCLAIMER = "trend-analysis-only; not SLA; this machine, not production";

/** Percentile of an array of samples (ms or ops). */
export function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

/** Median of an array of samples (mean of the two middle values for an even count). */
export function median(samples: readonly number[]): number {
  if (samples.length === 0) return NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * The four numbers every timed phase reports, keyed `<label>.ops|p50Ms|p99Ms|opsPerSec`.
 *
 * @param label - Phase name
 * @param latencies - Per-operation latencies (ms)
 * @param wallS - Wall-clock seconds of the whole phase
 */
export function phaseMetrics(
  label: string,
  latencies: readonly number[],
  wallS: number,
): Record<string, number> {
  const samples = [...latencies];
  return {
    [`${label}.ops`]: samples.length,
    [`${label}.p50Ms`]: Number(percentile(samples, 50).toFixed(3)),
    [`${label}.p99Ms`]: Number(percentile(samples, 99).toFixed(3)),
    [`${label}.opsPerSec`]: Number((samples.length / wallS).toFixed(1)),
  };
}

export function summarize(samples: number[]): {
  p50Ms: number;
  p99Ms: number;
  opsPerSec: number;
} {
  const total = samples.reduce((a, b) => a + b, 0);
  return {
    p50Ms: Number(percentile(samples, 50).toFixed(3)),
    p99Ms: Number(percentile(samples, 99).toFixed(3)),
    opsPerSec: total > 0 ? Number((samples.length / (total / 1000)).toFixed(1)) : 0,
  };
}

/** Write `src/bench/results/<group>-<timestamp>.json`. */
export async function writeArtifact(a: BenchArtifact): Promise<string> {
  const dir = new URL("../results/", import.meta.url).pathname;
  await Bun.$`mkdir -p ${dir}`.quiet();
  const path = `${dir}${a.group}-${Date.now()}.json`;
  await Bun.write(path, `${JSON.stringify(a, null, 2)}\n`);
  return path;
}
