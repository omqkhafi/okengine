/**
 * Paired measurement — two implementations of one contract (the 0.24 SQL path,
 * "legacy", and the OKModel path, "okmodel") timed on one database server, runs
 * alternated so drift (page cache, autovacuum, thermal state, noisy neighbours)
 * lands on both arms alike.
 *
 * A run is short, so a number is the median of `runs` runs (default 10). Per-op
 * phases also pool every latency for p50 / p99. The first run of every arm is a
 * discarded warm-up.
 */

import { median, percentile } from "./report.ts";

/** The two implementations under comparison. */
export const ARMS = ["legacy", "okmodel"] as const;

/** `legacy` · `okmodel`. */
export type ArmName = (typeof ARMS)[number];

/** One arm's numbers for one phase. */
export interface ArmResult {
  /** Median over runs of the mean milliseconds per operation. */
  readonly msPerOp: number;
  /** Pooled per-op latency percentiles (per-op phases only). */
  readonly p50Ms?: number;
  readonly p99Ms?: number;
  /** Median over runs of operations per second. */
  readonly opsPerSec: number;
}

/** Both arms of one phase. */
export interface PairResult {
  readonly runs: number;
  readonly opsPerRun: number;
  readonly legacy: ArmResult;
  readonly okmodel: ArmResult;
}

/** How long a phase runs. */
export interface PairOptions {
  /** Runs per arm after the warm-up. Default 10. */
  readonly runs?: number;
  /** Operations per run. */
  readonly opsPerRun: number;
}

const DEFAULT_RUNS = 10;

/** `legacy` first on even runs, `okmodel` first on odd ones. */
function order(run: number): readonly ArmName[] {
  return run % 2 === 0 ? ARMS : [ARMS[1], ARMS[0]];
}

function arm(runMs: readonly number[], opsPerRun: number, pooled?: readonly number[]): ArmResult {
  const msPerOp = median(runMs.map((ms) => ms / opsPerRun));
  return {
    msPerOp: Number(msPerOp.toFixed(4)),
    ...(pooled
      ? {
          p50Ms: Number(percentile([...pooled], 50).toFixed(3)),
          p99Ms: Number(percentile([...pooled], 99).toFixed(3)),
        }
      : {}),
    opsPerSec: Number((1000 / msPerOp).toFixed(1)),
  };
}

/**
 * Time one operation per arm, `opsPerRun` sequential calls per run.
 *
 * @param ops - The operation of each arm; `i` counts up across runs, so ids derived from it never repeat
 * @param options - Runs and operations per run
 */
export async function alternate(
  ops: Record<ArmName, (i: number) => Promise<unknown>>,
  options: PairOptions,
): Promise<PairResult> {
  const { opsPerRun } = options;
  const runs = options.runs ?? DEFAULT_RUNS;
  const wall: Record<ArmName, number[]> = { legacy: [], okmodel: [] };
  const lat: Record<ArmName, number[]> = { legacy: [], okmodel: [] };
  const next: Record<ArmName, number> = { legacy: 0, okmodel: 0 };

  for (let run = -1; run < runs; run++) {
    for (const name of order(Math.max(run, 0))) {
      const t0 = performance.now();
      const latencies: number[] = [];
      for (let k = 0; k < opsPerRun; k++) {
        const s = performance.now();
        await ops[name](next[name]++);
        latencies.push(performance.now() - s);
      }
      if (run < 0) continue;
      wall[name].push(performance.now() - t0);
      lat[name].push(...latencies);
    }
  }
  return {
    runs,
    opsPerRun,
    legacy: arm(wall.legacy, opsPerRun, lat.legacy),
    okmodel: arm(wall.okmodel, opsPerRun, lat.okmodel),
  };
}

/** One arm's numbers in a run of more than two implementations. */
export interface ManyResult<A extends string> {
  readonly runs: number;
  readonly opsPerRun: number;
  readonly arms: Readonly<Record<A, ArmResult>>;
}

/**
 * {@link alternate} for any set of arms (a third one, the bare driver, as the floor of
 * the other two). Arms rotate run by run so none always goes first.
 *
 * @param names - The arms, in order
 * @param ops - The operation of each arm
 * @param options - Runs and operations per run
 */
export async function alternateMany<A extends string>(
  names: readonly A[],
  ops: Record<A, (i: number) => Promise<unknown>>,
  options: PairOptions,
): Promise<ManyResult<A>> {
  const { opsPerRun } = options;
  const runs = options.runs ?? DEFAULT_RUNS;
  const wall = Object.fromEntries(names.map((n) => [n, [] as number[]])) as Record<A, number[]>;
  const lat = Object.fromEntries(names.map((n) => [n, [] as number[]])) as Record<A, number[]>;
  const next = Object.fromEntries(names.map((n) => [n, 0])) as Record<A, number>;

  for (let run = -1; run < runs; run++) {
    const turn = Math.max(run, 0) % names.length;
    for (const name of [...names.slice(turn), ...names.slice(0, turn)]) {
      const t0 = performance.now();
      const latencies: number[] = [];
      for (let k = 0; k < opsPerRun; k++) {
        const s = performance.now();
        await ops[name](next[name]++);
        latencies.push(performance.now() - s);
      }
      if (run < 0) continue;
      wall[name].push(performance.now() - t0);
      lat[name].push(...latencies);
    }
  }
  const arms = Object.fromEntries(names.map((n) => [n, arm(wall[n], opsPerRun, lat[n])])) as Record<
    A,
    ArmResult
  >;
  return { runs, opsPerRun, arms };
}

/**
 * Time whole batches (emit-to-deliver, a write burst plus its flush). Each call
 * does one run's work and returns how many items it handled.
 *
 * @param batches - One run of each arm; `run` counts up across runs from 0
 * @param options - Runs; `opsPerRun` is the item count a run returns
 */
export async function alternateBatches(
  batches: Record<ArmName, (run: number) => Promise<number>>,
  options: PairOptions,
): Promise<PairResult> {
  const { opsPerRun } = options;
  const runs = options.runs ?? DEFAULT_RUNS;
  const wall: Record<ArmName, number[]> = { legacy: [], okmodel: [] };
  const next: Record<ArmName, number> = { legacy: 0, okmodel: 0 };

  for (let run = -1; run < runs; run++) {
    for (const name of order(Math.max(run, 0))) {
      const t0 = performance.now();
      const items = await batches[name](next[name]++);
      const ms = performance.now() - t0;
      if (items !== opsPerRun) {
        throw new Error(`${name}: run handled ${items} items, expected ${opsPerRun}`);
      }
      if (run >= 0) wall[name].push(ms);
    }
  }
  return {
    runs,
    opsPerRun,
    legacy: arm(wall.legacy, opsPerRun),
    okmodel: arm(wall.okmodel, opsPerRun),
  };
}

/**
 * Flatten a phase into artifact metrics:
 * `<label>.<arm>.msPerOp|opsPerSec|p50Ms|p99Ms`, `<label>.ratio` (okmodel ÷ legacy ms per op),
 * `<label>.runs`, `<label>.opsPerRun`.
 *
 * @param label - Phase name
 * @param result - {@link alternate} or {@link alternateBatches} result
 */
export function pairMetrics(label: string, result: PairResult): Record<string, number> {
  const out: Record<string, number> = {
    [`${label}.runs`]: result.runs,
    [`${label}.opsPerRun`]: result.opsPerRun,
    [`${label}.ratio`]: Number((result.okmodel.msPerOp / result.legacy.msPerOp).toFixed(2)),
  };
  for (const name of ARMS) {
    for (const [key, value] of Object.entries(result[name])) out[`${label}.${name}.${key}`] = value;
  }
  return out;
}

/**
 * Record a phase into an artifact's metrics and log one line.
 *
 * @param into - Artifact metrics
 * @param tag - Log prefix, e.g. `[G18]`
 * @param label - Phase name
 * @param result - The phase's result
 */
export function recordPair(
  into: Record<string, number>,
  tag: string,
  label: string,
  result: PairResult,
): PairResult {
  Object.assign(into, pairMetrics(label, result));
  console.log(
    `${tag} ${label}: legacy ${result.legacy.msPerOp}ms/op (${result.legacy.opsPerSec}/s) · ` +
      `okmodel ${result.okmodel.msPerOp}ms/op (${result.okmodel.opsPerSec}/s) · ×${into[`${label}.ratio`]}`,
  );
  return result;
}
