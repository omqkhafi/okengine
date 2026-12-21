/**
 * `signal.concurrency` — one process runs several `once` jobs at a time, each on
 * a different ordering key; per-key order, retries, leases and shutdown hold.
 */
import { describe, expect, test } from "bun:test";

import { memorySignalDriver } from "../../drivers/signal-memory.ts";
import { createOncePool } from "../../drivers/signal-pool.ts";
import type { SignalBus } from "../../drivers/signal-types.ts";
import {
  signalVariants,
  type HarnessOpenOptions,
} from "../../engine-state/signals-test-helpers.ts";
import { signal } from "./declare.ts";

interface Opened {
  open(options: HarnessOpenOptions): Promise<SignalBus>;
  close(): Promise<void>;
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
            await Bun.sleep(20);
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
