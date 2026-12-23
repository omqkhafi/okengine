/**
 * Engine id benchmark on mitata. Not a test and not a gate: nothing here asserts a time.
 *
 * `newId()` is `okid()` of `okmodel/ids` behind one lazy load. Against
 * `crypto.randomUUID()`, one id and a batch of 100 (one multi-row insert).
 *
 * Run:   bun src/kernel/ids.bench.ts          (table)
 *        bun src/kernel/ids.bench.ts --json   (what `perf-report` Level 2 reads)
 *
 * Hot path: `src/kernel/new-id.ts` (see PERF.md).
 */

import { bench, do_not_optimize, group, run, summary } from "mitata";
import { newId } from "./new-id.ts";

/** Ids minted per batch in the representative workload (one multi-row insert). */
const BATCH = 100;

group("one id", () => {
  summary(() => {
    bench("crypto.randomUUID()", () => do_not_optimize(crypto.randomUUID())).baseline(true);
    bench("newId()", () => do_not_optimize(newId()));
  });
});

group(`${BATCH} ids (row-insert batch)`, () => {
  summary(() => {
    bench(`crypto.randomUUID() x${BATCH}`, () => {
      for (let i = 0; i < BATCH; i++) do_not_optimize(crypto.randomUUID());
    }).baseline(true);
    bench(`newId() x${BATCH}`, () => {
      for (let i = 0; i < BATCH; i++) do_not_optimize(newId());
    });
  });
});

if (process.argv.includes("--json")) {
  await run({ colors: false, format: { json: { debug: false, samples: false } } });
} else {
  await run();
}
