/**
 * Flag thresholds for `perf-report`. Mirrors the table in PERF.md.
 *
 * A metric is flagged only when it passes every condition in its row, and a
 * shrinking number is never flagged. Nothing here fails a build.
 */

// Bytes: the flag is computed once, in `src/release/measure.ts` from
// `EXPORT_REGRESSION_TOLERANCE_*` in `src/release/limits.ts` (growth past
// max(256 B, 2%)), and read from `BudgetSample.flagged`.

/** Module count: growth of at least this many modules... */
export const MODULES_MIN_GROWTH = 3;
/** ...and growth over this share of the previous count. */
export const MODULES_MIN_RATIO = 0.05;
/** Hot-path timing: median slowdown over this share, until a suite's noise is measured. */
export const TIMING_DEFAULT_RATIO = 0.05;
/** Hot-path timing once noise is known: flag beyond this multiple of it. */
export const TIMING_NOISE_MULTIPLE = 3;

/**
 * Module-count flag: growth of 3 or more modules AND over 5%.
 *
 * @param previous - Stored build-graph module count
 * @param current - Measured build-graph module count
 */
export function modulesFlagged(previous: number, current: number): boolean {
  const growth = current - previous;
  return growth >= MODULES_MIN_GROWTH && growth > previous * MODULES_MIN_RATIO;
}

/**
 * Names in `dependencies` that the base branch does not list.
 *
 * @param base - `dependencies` of the base branch
 * @param current - `dependencies` of the pull request
 */
export function newDependencies(
  base: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): string[] {
  return Object.keys(current)
    .filter((name) => !(name in base))
    .sort();
}

/**
 * Timing flag for a median change (positive means slower).
 *
 * @param change - (PR − base) / base
 * @param noise - Suite noise as a ratio, when it has been measured
 */
export function timingFlagged(change: number, noise?: number): boolean {
  const line = noise === undefined ? TIMING_DEFAULT_RATIO : noise * TIMING_NOISE_MULTIPLE;
  return change > line;
}
