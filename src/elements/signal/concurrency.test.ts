/**
 * `signal.concurrency` — one process runs several `once` jobs at a time, each on
 * a different ordering key; per-key order, retries, leases, shutdown and its
 * deadline hold on every queue.
 */
import { describe, expect, spyOn, test } from "bun:test";

import { memorySignalDriver } from "../../drivers/signal-memory.ts";
import { createOncePool } from "../../drivers/signal-pool.ts";
import {
  createBunSignalRedisClient,
  createSignalRedisFake,
  openRedisSignal,
} from "../../drivers/signal-redis.ts";
import type { SignalBus } from "../../drivers/signal-types.ts";
import {
  signalVariants,
  type HarnessOpenOptions,
} from "../../engine-state/signals-test-helpers.ts";
import { currentAbortSignal } from "../../kernel/abort-scope.ts";
import { startupRedisUrl } from "../../test/reset-element-registries.ts";
import { signal } from "./declare.ts";

interface Opened {
  open(options: HarnessOpenOptions): Promise<SignalBus>;
  close(): Promise<void>;
}

const redisUrlAtLoad = startupRedisUrl();

/** Several buses on one redis are several instances of one app. */
function redisHarness(
  redis: ReturnType<typeof createSignalRedisFake> | ReturnType<typeof createBunSignalRedisClient>,
  dispose: () => Promise<void>,
): Opened {
  const buses: SignalBus[] = [];
  return {
    async open(options) {
      const bus = await openRedisSignal({
        ...options,
        redis,
        compete: true,
        consumerId: `instance-${buses.length}`,
      });
      buses.push(bus);
      return bus;
    },
    async close() {
      for (const bus of buses) await bus.close();
      await dispose();
    },
  };
}

const implementations: ReadonlyArray<{ name: string; open(): Promise<Opened> }> = [
  {
    name: "memory",
    async open() {
      const buses: SignalBus[] = [];
      return {
        async open(options) {
          const bus = await memorySignalDriver.open(options);
          buses.push(bus);
          return bus;
        },
        async close() {
          for (const bus of buses) await bus.close();
        },
      };
    },
  },
  ...signalVariants(),
  {
    name: "redis (fake)",
    async open() {
      return redisHarness(createSignalRedisFake(), async () => {});
    },
  },
  ...(redisUrlAtLoad === undefined
    ? []
    : [
        {
          name: "redis (server)",
          async open() {
            const redis = createBunSignalRedisClient(redisUrlAtLoad);
            const admin = new Bun.RedisClient(redisUrlAtLoad);
            // The signal is named the same in every test, so its keys are cleared around each.
            const clear = async () => {
              for (const part of ["", "lease:", "attempts:", "dead:"]) {
                await admin.del(`oke:signal:${part}jobs`);
              }
            };
            await clear();
            return redisHarness(redis, async () => {
              await clear();
              admin.close();
              await (redis as { close?: () => Promise<void> }).close?.();
            });
          },
        },
      ]),
];

const jobs = signal.once("jobs", { retries: 3 });
const signals = new Map([[jobs.name, jobs]]);

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

interface Job {
  readonly key: string;
  readonly n: number;
}

for (const implementation of implementations) {
  describe(`signal concurrency · ${implementation.name}`, () => {
    async function withBus(
      options: Partial<HarnessOpenOptions>,
      body: (bus: SignalBus, harness: Opened) => Promise<void>,
    ): Promise<void> {
      const harness = await implementation.open();
      try {
        await body(await harness.open({ signals, ...options }), harness);
      } finally {
        await harness.close();
      }
    }

    for (const [concurrency, expected] of [
      [undefined, 4],
      [1, 1],
      [8, 6],
    ] as const) {
      test(`concurrency ${concurrency ?? "default"}: keys side by side, each key in order`, async () => {
        await withBus({ concurrency }, async (bus) => {
          const active = new Set<string>();
          const seen: Job[] = [];
          let max = 0;
          let overlap = false;
          await bus.subscribe("jobs", "worker", async (m) => {
            const job = m.payload as Job;
            if (active.has(job.key)) overlap = true;
            active.add(job.key);
            max = Math.max(max, active.size);
            // A key's first job is long enough that all six are queued while it still runs,
            // also when the bus is woken for each emit.
            await Bun.sleep(job.n === 0 ? 100 : 20);
            seen.push(job);
            active.delete(job.key);
          });
          const keys = ["a", "b", "c", "d", "e", "f"];
          for (let n = 0; n < 3; n++) {
            for (const key of keys) {
              await bus.emit("jobs", { key, n }, { key });
              // Distinct `createdAt` per key, so queue order is emission order.
              await Bun.sleep(1);
            }
          }
          await bus.drain();
          await until(() => seen.length === 18);
          expect(overlap).toBe(false);
          expect(max).toBe(expected);
          for (const key of keys) {
            expect(seen.filter((j) => j.key === key).map((j) => j.n)).toEqual([0, 1, 2]);
          }
        });
      }, 30_000);
    }

    test("a slow job holds back its own key only", async () => {
      await withBus({}, async (bus) => {
        const release = Promise.withResolvers<void>();
        const done: string[] = [];
        await bus.subscribe("jobs", "worker", async (m) => {
          const job = m.payload as Job;
          if (job.key === "slow" && job.n === 0) await release.promise;
          done.push(`${job.key}${job.n}`);
        });
        await bus.emit("jobs", { key: "slow", n: 0 }, { key: "slow" });
        const first = bus.drain();
        await Bun.sleep(20);
        // Emitted while the slow job runs.
        await bus.emit("jobs", { key: "slow", n: 1 }, { key: "slow" });
        await bus.emit("jobs", { key: "fast", n: 0 }, { key: "fast" });
        const second = bus.drain();
        await until(() => done.includes("fast0"));
        expect(done).toEqual(["fast0"]);
        release.resolve();
        await Promise.all([first, second]);
        await until(() => done.length === 3);
        expect(done).toEqual(["fast0", "slow0", "slow1"]);
      });
    }, 30_000);

    test("a retry stays ahead of the next message of its key", async () => {
      await withBus({}, async (bus) => {
        const ran: number[] = [];
        let failed = false;
        await bus.subscribe("jobs", "worker", async (m) => {
          const job = m.payload as Job;
          ran.push(job.n);
          if (job.n === 0 && !failed) {
            failed = true;
            throw new Error("once");
          }
        });
        await bus.emit("jobs", { key: "k", n: 0 }, { key: "k" });
        await Bun.sleep(2);
        await bus.emit("jobs", { key: "k", n: 1 }, { key: "k" });
        await bus.drain();
        await until(() => ran.length === 3);
        expect(ran).toEqual([0, 0, 1]);
      });
    }, 30_000);

    test("a job longer than its lease runs once", async () => {
      await withBus({ leaseMs: 150 }, async (bus) => {
        let runs = 0;
        await bus.subscribe("jobs", "worker", async () => {
          runs += 1;
          await Bun.sleep(500);
        });
        await bus.emit("jobs", { key: "k", n: 0 }, { key: "k" });
        const first = bus.drain();
        // Claim rounds after the original lease would have lapsed.
        await Bun.sleep(300);
        const second = bus.drain();
        await Promise.all([first, second]);
        expect(runs).toBe(1);
      });
    }, 30_000);

    test("quiesce waits for running jobs and leaves the rest to the next process", async () => {
      await withBus({ concurrency: 2 }, async (bus, harness) => {
        const release = Promise.withResolvers<void>();
        const done: number[] = [];
        let started = 0;
        await bus.subscribe("jobs", "worker", async (m) => {
          started += 1;
          await release.promise;
          done.push((m.payload as Job).n);
        });
        for (let n = 0; n < 5; n++) {
          await bus.emit("jobs", { key: `k${n}`, n }, { key: `k${n}` });
          await Bun.sleep(1);
        }
        void bus.drain();
        await until(() => started === 2);
        let quiet = false;
        const stopping = bus.quiesce!().then(() => {
          quiet = true;
        });
        await Bun.sleep(30);
        expect(quiet).toBe(false);
        release.resolve();
        await stopping;
        expect(done).toHaveLength(2);
        await bus.drain();
        expect(started).toBe(2);

        // The memory queue lives in the bus, so only a table has a next process.
        if (implementation.name === "memory") return;
        const next = await harness.open({ signals });
        await next.subscribe("jobs", "worker", async (m) => {
          done.push((m.payload as Job).n);
        });
        await next.drain();
        await until(() => done.length === 5);
        expect([...done].sort()).toEqual([0, 1, 2, 3, 4]);
      });
    }, 30_000);

    test("shutdown cuts a handler that never resolves, and the job runs again", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        await withBus({ shutdownTimeoutMs: 50 }, async (bus, harness) => {
          let aborted: AbortSignal | undefined;
          let started = 0;
          await bus.subscribe("jobs", "worker", async () => {
            started += 1;
            aborted = currentAbortSignal();
            await new Promise<never>(() => {});
          });
          await bus.emit("jobs", { key: "k", n: 0 }, { key: "k" });
          await Bun.sleep(1);
          await bus.emit("jobs", { key: "k", n: 1 }, { key: "k" });
          const draining = bus.drain();
          await until(() => started === 1);
          await Promise.all([bus.quiesce!(), bus.quiesce!()]);
          await draining;
          expect(aborted?.aborted).toBe(true);
          expect(started).toBe(1);
          const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
          expect(logged).toContain("aborted 1 running job(s)");
          expect(logged).toContain("key=k attempt=1");

          // The memory queue lives in the bus, so only a shared one has a next process.
          if (implementation.name === "memory") return;
          const ran: Array<[number, number]> = [];
          let clock = Date.now();
          const next = await harness.open({ signals, now: () => clock });
          await next.subscribe("jobs", "worker", async (m) => {
            ran.push([(m.payload as Job).n, m.attempts]);
          });
          // The cut job's lease holds its key until it lapses.
          await next.drain();
          expect(ran).toEqual([]);
          clock += 60_000;
          await next.drain();
          await until(() => ran.length === 2);
          expect(ran).toEqual([
            [0, 2],
            [1, 1],
          ]);
        });
      } finally {
        warn.mockRestore();
      }
    }, 30_000);

    test("two instances never run one key at once", async () => {
      if (implementation.name === "memory") return;
      await withBus({}, async (bus, harness) => {
        const other = await harness.open({ signals });
        const release = Promise.withResolvers<void>();
        const ran: string[] = [];
        const handler = (who: string) => async (m: { payload: unknown }) => {
          const job = m.payload as Job;
          ran.push(`${who}:${job.n}`);
          if (job.n === 0) await release.promise;
        };
        await bus.subscribe("jobs", "a", handler("a"));
        await other.subscribe("jobs", "b", handler("b"));
        await bus.emit("jobs", { key: "k", n: 0 }, { key: "k" });
        await Bun.sleep(1);
        await bus.emit("jobs", { key: "k", n: 1 }, { key: "k" });
        const first = bus.drain();
        await until(() => ran.length === 1);
        await other.drain();
        expect(ran).toEqual(["a:0"]);
        release.resolve();
        await first;
        await until(() => ran.length === 2);
      });
    }, 30_000);
  });
}

test("a job that settles during a claim round is not missed", async () => {
  const release = Promise.withResolvers<void>();
  const ran: number[] = [];
  let next = 0;
  let firstSettled = false;
  const pool = createOncePool({
    concurrency: 2,
    leaseMs: 30_000,
    consumers: () => ["worker"],
    // Message 1 waits behind message 0, as two messages of one key do.
    async claim() {
      if (next === 1 && !firstSettled) return undefined;
      return next < 2 ? next++ : undefined;
    },
    async run(job: number) {
      if (job === 0) await release.promise;
      ran.push(job);
      if (job === 0) firstSettled = true;
    },
    async renew() {},
    describe: String,
    // Message 0 settles after this round's claims already saw it in flight.
    async others() {
      release.resolve();
      await Bun.sleep(5);
      return false;
    },
  });
  await pool.drain();
  expect(ran).toEqual([0, 1]);
});

test("concurrency must be a positive integer", async () => {
  for (const concurrency of [0, -1, 1.5, Number.NaN]) {
    await expect(memorySignalDriver.open({ signals, concurrency })).rejects.toThrow(
      "signal.concurrency must be an integer",
    );
  }
});
