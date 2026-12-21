/**
 * G16 — Live reads: write-to-frame time, and 1 000 open reads on one instance.
 *
 * `fx.live(s.notes, { query })` through the SSE response encoder, writes through
 * the same OKModel client, on PostgreSQL (`OKE_TEST_POSTGRES_URL`).
 *
 * - **latency** — one open read; time from calling `insert` to the frame that
 *   holds the row, over 100 writes.
 * - **shared** — 1 000 open reads of one query (OKModel reads once per wake).
 * - **distinct** — 1 000 open reads of 1 000 queries (one read each per wake).
 *
 * Memory is resident and heap growth for opening the 1 000 reads, after a full
 * GC, divided by the reads. Frames per second counts frames received over the
 * time from each write until all 1 000 reads have the new snapshot.
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=… bun test ./src/bench/g16-live-query-fanout.bench.ts
 */

import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { watch } from "okmodel/pg/watch";
import { testing } from "okmodel/testing";

import { encodeExecuteResult } from "../compiler/response.ts";
import { memoryDrivers } from "../drivers/memory.ts";
import { postgresDriver } from "../drivers/postgres.ts";
import { store } from "../elements/store/declare.ts";
import { createStoreRuntime } from "../elements/store/runtime.ts";
import { createFx } from "../kernel/fx.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { DISCLAIMER, HARDWARE, percentile, writeArtifact } from "./lib/report.ts";

const RUN = process.env.OKE_BENCH === "1";
const PG = RUN ? (await isolatedPostgres())?.url : undefined;

const CAL = process.env.OKE_BENCH_CAL === "1";
const OPEN = CAL ? 20 : 1_000;
const LATENCY_WRITES = CAL ? 5 : 100;
const FANOUT_WRITES = CAL ? 2 : 10;

const notes = table("notes", { id: t.identity(), body: t.text() }, { watch: watch() });
const appSchema = schema({ tables: [notes] });
const db = store.sql("db", { schema: appSchema });

describe.skipIf(!PG)("G16 live reads", () => {
  test("write-to-frame time and 1 000 open reads", async () => {
    const url = PG!;
    const harness = await testing(openBun({ url }), { schema: appSchema });
    const { sql: _sql, ...others } = memoryDrivers;
    const runtime = createStoreRuntime({
      drivers: { sql: postgresDriver, ...others },
      sql: { db: { name: "db", primary: { url } } },
      modelAdapter: "bun",
    });
    runtime.register(db);
    await runtime.startModels();

    const liveLimits = { max: OPEN, maxPerPrincipal: OPEN };
    const fx = createFx({
      flow: "bench.live",
      effects: { reads: ["sql:notes"], writes: ["sql:notes"] },
      storeRuntime: runtime,
      liveLimits,
    });
    const table_ = fx.store(db).notes;

    /** Open one read and count its frames as they arrive. */
    const openRead = async (limit: number) => {
      const stream = fx.live(table_, { query: { orderBy: { id: "desc" }, limit } });
      const response = await encodeExecuteResult({ output: stream });
      const body = response.body!.getReader();
      const state = { frames: 0, bytes: 0, latest: "" };
      const decoder = new TextDecoder();
      let waiter: (() => void) | undefined;
      const pump = (async () => {
        let rest = "";
        for (;;) {
          const step = await body.read();
          if (step.done) return;
          state.bytes += step.value.byteLength;
          rest += decoder.decode(step.value, { stream: true });
          for (let end = rest.indexOf("\n\n"); end >= 0; end = rest.indexOf("\n\n")) {
            state.latest = rest.slice(0, end);
            rest = rest.slice(end + 2);
            state.frames += 1;
            waiter?.();
          }
        }
      })().catch(() => undefined);
      /** Resolve once a frame containing `text` is the latest. */
      const until = (text: string) =>
        new Promise<void>((resolve) => {
          const check = () => {
            if (state.latest.includes(text)) resolve();
          };
          waiter = check;
          check();
        });
      return {
        state,
        until,
        async close() {
          await body.cancel();
          await pump;
        },
      };
    };

    const metrics: Record<string, number> = {};

    // Latency: one open read.
    const one = await openRead(10);
    await one.until('"rows"');
    const samples: number[] = [];
    for (let i = 0; i < LATENCY_WRITES; i += 1) {
      const body = `latency-${i}-`;
      const started = performance.now();
      const written = Promise.resolve(table_.insert({ body }));
      await one.until(body);
      samples.push(performance.now() - started);
      await written;
    }
    await one.close();
    metrics.writeToFrameP50Ms = Number(percentile(samples, 50).toFixed(2));
    metrics.writeToFrameP99Ms = Number(percentile(samples, 99).toFixed(2));

    for (const mode of ["shared", "distinct"] as const) {
      Bun.gc(true);
      const before = process.memoryUsage();
      const openStarted = performance.now();
      const reads = await Promise.all(
        Array.from({ length: OPEN }, (_, i) => openRead(mode === "shared" ? 10 : 10 + i)),
      );
      await Promise.all(reads.map((r) => r.until('"rows"')));
      metrics[`${mode}_openMs`] = Math.round(performance.now() - openStarted);
      Bun.gc(true);
      const after = process.memoryUsage();
      metrics[`${mode}_heapKbPerRead`] = Number(
        ((after.heapUsed - before.heapUsed) / OPEN / 1024).toFixed(1),
      );
      metrics[`${mode}_rssMbFor1000`] = Number(((after.rss - before.rss) / 1024 ** 2).toFixed(1));

      let frames = 0;
      let busyMs = 0;
      const wall: number[] = [];
      for (let i = 0; i < FANOUT_WRITES; i += 1) {
        const body = `${mode}-${i}-`;
        const count = reads.reduce((n, r) => n + r.state.frames, 0);
        const started = performance.now();
        const written = Promise.resolve(table_.insert({ body }));
        await Promise.all(reads.map((r) => r.until(body)));
        const took = performance.now() - started;
        await written;
        wall.push(took);
        busyMs += took;
        frames += reads.reduce((n, r) => n + r.state.frames, 0) - count;
      }
      metrics[`${mode}_framesPerSec`] = Math.round((frames / busyMs) * 1000);
      metrics[`${mode}_allReadsP50Ms`] = Number(percentile(wall, 50).toFixed(1));
      await Promise.all(reads.map((r) => r.close()));
    }

    const path = await writeArtifact({
      group: "g16-live-query-fanout",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command: "OKE_BENCH=1 bun test ./src/bench/g16-live-query-fanout.bench.ts",
      metrics,
      issues: [],
      fixes: [],
      remeasured: null,
    });
    console.log(`G16 artifact → ${path}`);
    console.table(metrics);
    expect(metrics.shared_framesPerSec).toBeGreaterThan(0);

    await runtime.close();
    await harness.close();
  }, 600_000);
});
