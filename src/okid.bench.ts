/**
 * OKID benchmark on mitata. Not a test and not a gate: nothing here asserts a time.
 *
 * Two views, as `perf-bench` asks:
 * - absolute: ns per call for each variant, on the call shape callers use;
 * - platform baseline: `crypto.randomUUID()`, the closest built-in doing the
 *   same job (an application id), in the same group so mitata prints the ratio.
 * A third group is the representative workload: a batch of ids per row insert.
 *
 * Run:   bun src/okid.bench.ts          (table)
 *        bun src/okid.bench.ts --json   (what `perf-report` Level 2 reads)
 *
 * Hot path: `src/okid.ts`, `src/okid-pool.ts` (see PERF.md).
 */

import { bench, do_not_optimize, group, run, summary } from "mitata";
import { okid } from "./okid.ts";

/** Ids minted per batch in the representative workload (one multi-row insert). */
const BATCH = 100;

group("one id", () => {
  summary(() => {
    bench("crypto.randomUUID()", () => do_not_optimize(crypto.randomUUID())).baseline(true);
    bench("okid()", () => do_not_optimize(okid()));
    bench("okid({sortable:true})", () => do_not_optimize(okid({ sortable: true })));
    // Worst case for rejection sampling: a 54-char alphabet is not a power of two.
    bench("okid({lookAlikes:false})", () => do_not_optimize(okid({ lookAlikes: false })));
  });
});

group(`${BATCH} ids (row-insert batch)`, () => {
  summary(() => {
    bench(`crypto.randomUUID() x${BATCH}`, () => {
      for (let i = 0; i < BATCH; i++) do_not_optimize(crypto.randomUUID());
    }).baseline(true);
    bench(`okid() x${BATCH}`, () => {
      for (let i = 0; i < BATCH; i++) do_not_optimize(okid());
    });
  });
});

if (process.argv.includes("--json")) {
  await run({ colors: false, format: { json: { debug: false, samples: false } } });
} else {
  await run();
}
