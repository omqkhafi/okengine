/**
 * Suite noise: run one bench several times on unchanged code and report how far
 * each benchmark moves on its own. This is the figure a Level 2 flag line is
 * calibrated against (3× noise), measured on `main` by the manual Level 3 job.
 */

import { median, spread } from "./stats.ts";

/**
 * Noise table for one suite.
 *
 * @param suite - Bench file
 * @param runs - Mean ns per run, by benchmark alias
 */
export function formatNoise(suite: string, runs: ReadonlyMap<string, readonly number[]>): string {
  const lines = [
    `### Noise · \`${suite}\``,
    "",
    "Same commit, same machine, repeated runs. Noise is (max − min) / median per benchmark; the suite figure is the largest.",
    "",
    "| Benchmark | Runs | Median | Noise (max − min) / median |",
    "| --- | --- | --- | --- |",
  ];
  let worst = 0;
  for (const [alias, values] of runs) {
    const mid = median(values);
    const { min, max } = spread(values);
    const noise = (max - min) / mid;
    worst = Math.max(worst, noise);
    lines.push(
      `| ${alias} | ${values.length} | ${mid.toFixed(1)} ns | ${(noise * 100).toFixed(1)}% |`,
    );
  }
  lines.push(
    "",
    `**Suite noise: ${(worst * 100).toFixed(1)}%.** Write it into PERF.md ("Suite noise"); the Level 2 flag line becomes 3× this figure.`,
  );
  return lines.join("\n");
}
