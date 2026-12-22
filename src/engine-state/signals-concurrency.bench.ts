/**
 * `once` throughput by `signal.concurrency` on real PostgreSQL. Run by hand:
 *
 *   OKE_TEST_POSTGRES_URL=postgres://… bun src/engine-state/signals-concurrency.bench.ts
 *
 * 1,000 messages over 50 ordering keys are queued first, then one instance
 * drains them with a handler that sleeps 5 ms: at concurrency 1 and at the
 * default. Each run also checks that every key finished in emission order, with
 * no two messages of a key running at once.
 *
 * It creates its own database on the server (`oke_bench_sig_<pid>`) and drops it.
 */
import { connect, open as openBun } from "okmodel/pg/bun";
import { testing } from "okmodel/testing";

import { SIGNAL_DEFAULT_CONCURRENCY } from "../drivers/signal-pool.ts";
import { signal } from "../elements/signal/declare.ts";
import { OKE_TEST_POSTGRES_URL, okeTestSchema } from "../tables/test-helpers.ts";
import { engineDb } from "./db.ts";
import { openModelSignal } from "./signals.ts";

const serverUrl = OKE_TEST_POSTGRES_URL;
if (serverUrl === undefined) {
  console.log("signals-concurrency.bench: set OKE_TEST_POSTGRES_URL to run");
  process.exit(0);
}
const dbName = `oke_bench_sig_${process.pid}`;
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

const KEYS = 50;
const PER_KEY = 20;
const job = signal.once("bench.jobs", { optional: true });
const signals = new Map([[job.name, job]]);
const model = okeTestSchema();
const harness = await testing(openBun({ url }), { schema: model });
const client = connect(url, { schema: model });

try {
  for (const concurrency of [1, SIGNAL_DEFAULT_CONCURRENCY]) {
    const bus = await openModelSignal(engineDb(client), { signals, concurrency });
    for (let n = 0; n < PER_KEY; n++) {
      for (let k = 0; k < KEYS; k++) {
        await bus.emit(job.name, { k, n }, { key: `key${k}` });
      }
    }

    const next = Array.from({ length: KEYS }, () => 0);
    const busy = new Set<number>();
    let done = 0;
    let broken = 0;
    await bus.subscribe(job.name, "bench", async (m) => {
      const { k, n } = m.payload as { k: number; n: number };
      if (busy.has(k) || next[k] !== n) broken += 1;
      busy.add(k);
      await Bun.sleep(5);
      busy.delete(k);
      next[k] = n + 1;
      done += 1;
    });
    const started = performance.now();
    while (done < KEYS * PER_KEY) await bus.drain();
    const seconds = (performance.now() - started) / 1000;
    console.log(
      `concurrency ${concurrency}: ${done} messages, ${KEYS} keys, 5 ms handler: ` +
        `${(done / seconds).toFixed(0)} jobs/s, per-key order violations: ${broken}`,
    );
    await bus.close();
  }
} finally {
  await (client as unknown as { close?(): Promise<void> }).close?.();
  await harness.close();
  await onServer(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
}
