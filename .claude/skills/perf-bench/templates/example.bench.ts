/**
 * Template for a mitata bench. Copy to `src/<thing>.bench.ts`, rename, and add
 * the file to the Hot paths table in PERF.md.
 *
 * Absolute numbers on a representative workload first, the platform baseline
 * second. Nothing here asserts a time.
 *
 * Run:   bun src/<thing>.bench.ts          (table)
 *        bun src/<thing>.bench.ts --json   (what perf-report Level 2 reads)
 */

import { bench, do_not_optimize, group, run, summary } from "mitata";

// Replace with the code under test and its closest built-in.
const underTest = (input: string): unknown => JSON.parse(input);
const platform = (input: string): unknown => JSON.parse(input);

/** A payload shaped like the real one, not an empty object. */
const PAYLOAD = JSON.stringify({ id: "usr_1", tags: ["a", "b"], nested: { n: 1 } });

group("parse one payload", () => {
  summary(() => {
    bench("platform baseline", () => do_not_optimize(platform(PAYLOAD))).baseline(true);
    bench("under test", () => do_not_optimize(underTest(PAYLOAD)));
  });
});

if (process.argv.includes("--json")) {
  await run({ colors: false, format: { json: { debug: false, samples: false } } });
} else {
  await run();
}
