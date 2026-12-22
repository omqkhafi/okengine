/**
 * G3d — `broadcast` fan-out on the OKModel signal store.
 *
 * N subscribers each receive every message. A run emits a batch of messages one
 * at a time and drains until all are delivered; the bus is open as boot opens
 * it, so `LISTEN` wakes drains of its own while the batch is emitted. Every
 * level starts from an empty queue. The figure is the median run, after one
 * discarded warm-up.
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g03-signal-fanout.bench.ts --timeout 600000
 */

import { beforeAll, describe, test } from "bun:test";

import { signal } from "../elements/signal/declare.ts";
import { applyEngineTables, isolatedPostgres } from "../tables/test-helpers.ts";
import { LIVE_PG } from "./lib/infra.ts";
import { openBenchSignalStore } from "./lib/signal-bus.ts";
import { DISCLAIMER, HARDWARE, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const RUNS = 10;
const BROADCASTS = 20;
const SUBSCRIBERS = [10, 50, 200];

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;

beforeAll(async () => {
  // The engine tables go with the database, which `isolatedPostgres` drops.
  if (iso) await applyEngineTables(iso.url);
}, 30_000);

describe.skipIf(!ENABLED)("G3d — broadcast fan-out", () => {
  test(`${BROADCASTS} broadcasts x ${SUBSCRIBERS.join("/")} subscribers`, async () => {
    const metrics: Record<string, number> = {};
    for (const subscribers of SUBSCRIBERS) {
      const store = openBenchSignalStore(iso!.url);
      await store.db.oke_signal_messages.delete({ where: { delivery: "broadcast" } });
      const decl = signal.broadcast(`g3d-fan-${subscribers}`);
      const bus = await store.open(new Map([[decl.name, decl]]));
      let got = 0;
      for (let s = 0; s < subscribers; s++) {
        await bus.subscribe(decl.name, `s${s}`, async () => {
          got++;
        });
      }
      const perBroadcast: number[] = [];
      for (let run = 0; run <= RUNS; run++) {
        const target = got + subscribers * BROADCASTS;
        const t0 = performance.now();
        for (let n = 0; n < BROADCASTS; n++) await bus.emit(decl.name, { run, n });
        const deadline = Date.now() + 30_000;
        while (got < target) {
          if (Date.now() > deadline) throw new Error(`delivered ${got} of ${target}`);
          await bus.drain();
        }
        if (run > 0) perBroadcast.push((performance.now() - t0) / BROADCASTS);
      }
      await store.close();
      perBroadcast.sort((a, b) => a - b);
      const median = (perBroadcast[RUNS / 2 - 1]! + perBroadcast[RUNS / 2]!) / 2;
      metrics[`fanout${subscribers}MsPerBroadcast`] = Number(median.toFixed(3));
      metrics[`fanout${subscribers}DeliveriesPerSec`] = Math.round((subscribers * 1_000) / median);
    }
    console.log("[G3d]", JSON.stringify(metrics));
    await writeArtifact({
      group: "G3d-signal-fanout",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g03-signal-fanout.bench.ts --timeout 600000",
      metrics,
      issues: [],
      fixes: [],
      remeasured: null,
    });
  }, 500_000);
});
