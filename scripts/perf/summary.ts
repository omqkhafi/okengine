/** Job-summary output: the report goes to the step summary only, never to a PR comment. */

import { appendFileSync } from "node:fs";

/**
 * Print markdown and, on GitHub Actions, append it to the job summary.
 *
 * @param markdown - Report text
 */
export function writeSummary(markdown: string): void {
  process.stdout.write(`${markdown}\n`);
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (target) appendFileSync(target, `${markdown}\n`);
}

/**
 * Seconds since the job's first step, when the workflow exported `PERF_JOB_START`.
 */
export function secondsSinceJobStart(): number | undefined {
  const start = Number(process.env.PERF_JOB_START);
  if (!Number.isFinite(start) || start <= 0) return undefined;
  return Math.round(Date.now() / 1000 - start);
}
