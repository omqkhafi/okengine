/**
 * One sequential timed phase — `ops` calls of `op`, each timed — merged into an
 * artifact's metrics as `<label>.ops|p50Ms|p99Ms|opsPerSec`.
 */

import { percentile, phaseMetrics } from "./report.ts";

/**
 * Run a phase and record it.
 *
 * @param into - Artifact metrics the phase's four numbers are added to
 * @param tag - Log prefix, e.g. `[G8a]`
 * @param label - Phase name
 * @param ops - Calls to make
 * @param op - One operation; `i` counts from 0
 * @returns Every latency (ms), for a caller that wants more than the four numbers
 */
export async function runPhase(
  into: Record<string, number>,
  tag: string,
  label: string,
  ops: number,
  op: (i: number) => Promise<unknown>,
): Promise<number[]> {
  const latencies: number[] = [];
  const t0 = performance.now();
  for (let i = 0; i < ops; i++) {
    const s = performance.now();
    await op(i);
    latencies.push(performance.now() - s);
  }
  Object.assign(into, phaseMetrics(label, latencies, (performance.now() - t0) / 1000));
  console.log(
    `${tag} ${label}: ops=${ops} p50=${percentile(latencies, 50).toFixed(3)}ms ` +
      `p99=${percentile(latencies, 99).toFixed(3)}ms ${into[`${label}.opsPerSec`]}/s`,
  );
  return latencies;
}
