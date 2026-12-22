/**
 * `once` throughput by `signal.concurrency` on a real Redis. Run by hand:
 *
 *   OKE_TEST_REDIS_URL=redis://127.0.0.1:6379 bun src/drivers/signal-redis-concurrency.bench.ts
 *
 * 1,000 messages over 50 ordering keys are queued first, then one instance
 * drains them with a handler that sleeps 5 ms: at concurrency 1 and at the
 * default. Each run also checks that every key finished in emission order, with
 * no two messages of a key running at once. It deletes the keys it made.
 */
import { signal } from "../elements/signal/declare.ts";
import { SIGNAL_DEFAULT_CONCURRENCY } from "./signal-pool.ts";
import { createBunSignalRedisClient, openRedisSignal } from "./signal-redis.ts";

const url = process.env.OKE_TEST_REDIS_URL;
if (url === undefined) {
  console.log("signal-redis-concurrency.bench: set OKE_TEST_REDIS_URL to run");
  process.exit(0);
}

const KEYS = 50;
const PER_KEY = 20;
const admin = new Bun.RedisClient(url);

for (const concurrency of [1, SIGNAL_DEFAULT_CONCURRENCY]) {
  const job = signal.once(`bench.jobs.${process.pid}.${concurrency}`, { optional: true });
  const redis = createBunSignalRedisClient(url);
  const bus = await openRedisSignal({
    signals: new Map([[job.name, job]]),
    redis,
    compete: true,
    consumerId: "bench",
    concurrency,
  });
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
  for (const part of ["", "lease:", "attempts:", "dead:"]) {
    await admin.del(`oke:signal:${part}${job.name}`);
  }
  await (redis as { close?: () => Promise<void> }).close?.();
}
admin.close();
process.exit(0);
