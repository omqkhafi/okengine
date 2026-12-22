/**
 * First and warm `runs.query` over 100,000 stored events, on PGlite and, with
 * `OKE_TEST_POSTGRES_URL`, on real PostgreSQL. Run by hand:
 *
 *   OKE_TEST_POSTGRES_URL=postgres://… bun src/engine-state/runs.bench.ts
 *
 * Half of the rows carry an error code, so the table has both kinds of value.
 */
import { jsonbCell } from "./db.ts";
import { createEngineState } from "./index.ts";
import type { WideEvent } from "../runs/types.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";

const ROWS = Number(process.env.OKE_BENCH_ROWS ?? 100_000);
const WARM = 21;
const SQL = "SELECT flow, count(*) AS n, avg(duration_ms) AS ms FROM runs GROUP BY flow";

function event(i: number): WideEvent {
  const startedAt = Date.now() - i;
  return {
    id: `run-${i}`,
    flow: `flow.${i % 20}`,
    trigger: "http",
    plane: "user",
    tenant: `t${i % 7}`,
    gates: ["authed"],
    cache: "none",
    effects: [{ kind: "read", resource: "sql:items", at: startedAt }],
    logs: [],
    durationMs: (i % 100) + 0.25,
    startedAt,
    endedAt: startedAt + 5,
    dimensions: { flow: `flow.${i % 20}` },
    input: { id: i, note: "it's here" },
    error: i % 2 === 0 ? null : { code: "E", message: "m" },
  } as unknown as WideEvent;
}

for (const variant of okeModelVariants()) {
  const model = await variant.open();
  try {
    const state = createEngineState(model.db);
    for (let from = 0; from < ROWS; from += 2_000) {
      const batch = Array.from({ length: Math.min(2_000, ROWS - from) }, (_, i) => event(from + i));
      await state.db.oke_runs.insert(batch.map((e) => ({ id: e.id, payload: jsonbCell(e) })));
    }
    const store = state.runs();
    const time = async () => {
      const t0 = performance.now();
      await store.query(SQL);
      return performance.now() - t0;
    };
    const first = await time();
    const warm: number[] = [];
    for (let i = 0; i < WARM; i++) warm.push(await time());
    warm.sort((a, b) => a - b);
    console.log(
      `runs.bench ${variant.name}: rows=${ROWS} first=${(first / 1000).toFixed(2)}s ` +
        `warm p50=${warm[WARM >> 1]!.toFixed(0)}ms`,
    );
    await store.close();
  } finally {
    await model.close();
  }
}
process.exit(0);
