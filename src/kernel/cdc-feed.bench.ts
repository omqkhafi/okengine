/**
 * CDC feed latency and throughput on real PostgreSQL. Run by hand:
 *
 *   OKE_TEST_POSTGRES_URL=postgres://… bun src/kernel/cdc-feed.bench.ts
 *
 * - latency: time from a write returning to the `changed()` flow starting, median
 *   and spread over 100 writes made one after another to different keys.
 * - throughput: jobs per second for 1,000 writes across 50 keys (20 per key), from
 *   the first write to the last flow finishing, on one instance.
 *
 * It creates its own database on the server (`oke_bench_<pid>`) and drops it.
 */
import { schema, table, t } from "okmodel/pg";
import { connect, open as openBun } from "okmodel/pg/bun";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { postgresDriver } from "../drivers/postgres.ts";
import { sql } from "../elements/store/declare.ts";
import { createStoreRuntime } from "../elements/store/runtime.ts";
import { OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { okeTables } from "../tables/index.ts";
import { oke } from "./app.ts";
import type { CdcPayload } from "./cdc-payload.ts";
import { flow, type AnyFlowDef } from "./flow.ts";

const serverUrl = OKE_TEST_POSTGRES_URL;
if (serverUrl === undefined) {
  console.log("cdc-feed.bench: set OKE_TEST_POSTGRES_URL to run");
  process.exit(0);
}
const dbName = `oke_bench_${process.pid}`;
const onServer = async (statement: string) => {
  const admin = new Bun.SQL(serverUrl, { max: 1 });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.close();
  }
};
await onServer(`CREATE DATABASE "${dbName}"`);
const target = new URL(serverUrl);
target.pathname = `/${dbName}`;
const url = target.toString();

const notes = table(
  "notes",
  { id: t.text().primaryKey(), body: t.text() },
  { tenancy: global("bench"), watch: watch({ feed: { keep: "1d" } }) },
);
const model = schema({
  tables: [...okeTables, notes],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
const app = sql("app", { schema: model });

const startedAt = new Map<string, number>();
let finished = 0;
const watcher = flow("bench.watch", {
  effects: { reads: ["sql:app"] },
  do: (payload: CdcPayload) => {
    startedAt.set(`${payload.op}:${String(payload.key["id"])}`, performance.now());
    finished += 1;
  },
});
const host = oke({
  name: "cdc-bench",
  env: "test",
  autoBoot: false,
  startScheduler: false,
  stores: [app],
  bindings: [
    { trigger: { kind: "cdc", table: "notes", store: "app" }, flow: watcher as AnyFlowDef },
  ],
  config: { drivers: { signal: { test: "postgres" } } },
  elements: {
    store: createStoreRuntime({
      drivers: { sql: postgresDriver },
      sql: { app: { name: "app", primary: { url } } },
      modelAdapter: "bun",
    }),
  },
});

const harness = await testing(openBun({ url }), { schema: model });
const writer = connect(url, { schema: model });
try {
  await host.boot();
  const until = async (check: () => boolean, ms = 120_000) => {
    const deadline = performance.now() + ms;
    while (performance.now() < deadline) {
      if (check()) return;
      await Bun.sleep(1);
    }
    throw new Error("timed out");
  };

  // Warm the connections and the claim path, outside the measurement.
  await writer.notes.insert({ id: "warm", body: "w" });
  await until(() => finished === 1);

  const latencies: number[] = [];
  for (let i = 0; i < 100; i++) {
    const id = `lat${i}`;
    const before = performance.now();
    await writer.notes.insert({ id, body: "x" });
    const written = performance.now();
    await until(() => startedAt.has(`insert:${id}`));
    latencies.push(startedAt.get(`insert:${id}`)! - written);
    void before;
  }
  latencies.sort((a, b) => a - b);
  const q = (p: number) =>
    latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))]!;
  console.log(
    `latency, write returned -> flow started, 100 writes: ` +
      `median ${q(0.5).toFixed(1)} ms, p90 ${q(0.9).toFixed(1)} ms, min ${latencies[0]!.toFixed(1)} ms, max ${latencies.at(-1)!.toFixed(1)} ms`,
  );

  const base = finished;
  const keys = 50;
  const perKey = 20;
  const t0 = performance.now();
  // 1,000 writes: 50 inserts, then 19 updates of each key, interleaved across keys.
  await Promise.all(
    Array.from({ length: keys }, async (_, k) => {
      await writer.notes.insert({ id: `thr${k}`, body: "0" });
      for (let n = 1; n < perKey; n++) {
        await writer.notes.update({ where: { id: `thr${k}` }, set: { body: String(n) } });
      }
    }),
  );
  const written = performance.now();
  await until(() => finished - base === keys * perKey);
  const t1 = performance.now();
  const jobs = keys * perKey;
  console.log(
    `throughput, ${jobs} writes across ${keys} keys, one instance: ` +
      `${((jobs / (t1 - t0)) * 1000).toFixed(0)} jobs/s ` +
      `(writes took ${(written - t0).toFixed(0)} ms, last job finished ${(t1 - written).toFixed(0)} ms after the last write)`,
  );
} finally {
  await host.stop();
  await (writer as unknown as { close?(): Promise<void> }).close?.();
  await harness.close();
  await onServer(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}
