/**
 * Signal delivery-mode adversarial proofs:
 * - once: one message → exactly one of two competing consumers
 * - once: retries then DLQ (and deadLetter: false)
 * - broadcast: every subscriber gets a copy
 * - live: late subscriber replays full retained history (unbounded)
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  createBunSignalRedisClient,
  createPostgresSignalFake,
  createSignalNatsFake,
  createSignalRedisFake,
  memorySignalDriver,
  natsSignalDriver,
  postgresSignalDriver,
  redisSignalDriver,
  type SignalBus,
  type SignalDriver,
} from "../../drivers/index.ts";
import { modelSignalDrivers } from "../../engine-state/signals-test-helpers.ts";
import { startupRedisUrl } from "../../test/reset-element-registries.ts";
import { signal, type SignalDecl } from "./declare.ts";
import type { LiveEvent } from "../../drivers/signal-types.ts";

async function takeLivePayloads(iter: AsyncIterable<LiveEvent>, n: number): Promise<unknown[]> {
  return (await takeLiveEvents(iter, n)).map((e) => e.payload);
}

async function takeLiveEvents(iter: AsyncIterable<LiveEvent>, n: number): Promise<LiveEvent[]> {
  const out: LiveEvent[] = [];
  const it = iter[Symbol.asyncIterator]();
  try {
    while (out.length < n) {
      const step = await it.next();
      if (step.done) break;
      out.push(step.value);
    }
  } finally {
    await it.return?.();
  }
  return out;
}

/** The redis driver on a live server. Empty without a Redis URL. */
function realRedisDrivers() {
  const url = startupRedisUrl();
  if (!url) return [];
  const clients: Array<ReturnType<typeof createBunSignalRedisClient>> = [];
  return [
    {
      label: "redis server",
      driver: redisSignalDriver,
      setup: () => {
        const redis = createBunSignalRedisClient(url);
        clients.push(redis);
        return { redis };
      },
      reset: async (decls: readonly SignalDecl[]) => {
        const admin = new Bun.RedisClient(url);
        for (const { name } of decls) {
          await admin.del(
            `oke:signal:${name}`,
            `oke:signal:attempts:${name}`,
            `oke:signal:dead:${name}`,
          );
        }
        admin.close();
      },
      close: async () => {
        // The bus does not close a client it was given.
        while (clients.length) await (clients.pop() as { close?: () => unknown }).close?.();
      },
    },
  ];
}

const drivers: Array<{
  label: string;
  driver: SignalDriver;
  setup?: () => Record<string, unknown>;
  /** Clear what an earlier run left on a server, before the bus opens. */
  reset?: (decls: readonly SignalDecl[]) => Promise<void>;
  /** Release what `setup` opened. */
  close?: () => Promise<void>;
}> = [
  { label: "memory", driver: memorySignalDriver },
  {
    label: "postgres",
    driver: postgresSignalDriver,
    setup: () => ({ sql: createPostgresSignalFake() }),
  },
  ...modelSignalDrivers(),
  {
    label: "redis",
    driver: redisSignalDriver,
    setup: () => ({ redis: createSignalRedisFake() }),
  },
  ...realRedisDrivers(),
  {
    label: "nats",
    driver: natsSignalDriver,
    setup: () => ({ nats: createSignalNatsFake() }),
  },
];

const openBuses: SignalBus[] = [];

afterEach(async () => {
  while (openBuses.length) {
    await openBuses.pop()!.close();
  }
});

async function openBus(
  driver: SignalDriver,
  decls: readonly SignalDecl[],
  extra: Record<string, unknown> = {},
  reset?: (decls: readonly SignalDecl[]) => Promise<void>,
): Promise<SignalBus> {
  await reset?.(decls);
  const signals = new Map(decls.map((d) => [d.name, d]));
  const bus = await driver.open({
    signals,
    ...extra,
  });
  openBuses.push(bus);
  return bus;
}

for (const { label, driver, setup, reset, close } of drivers) {
  describe(`signal delivery modes · ${label}`, () => {
    if (close) {
      afterEach(async () => {
        while (openBuses.length) await openBuses.pop()!.close();
        await close();
      });
    }

    test("once: one message reaches exactly one of two competing consumers", async () => {
      // Shape matches Linkly linkClicked / Provisions order-placed.
      const once = signal.once("link-clicked", { retries: 3, deadLetter: true });
      const bus = await openBus(driver, [once], setup?.() ?? {}, reset);
      const got: string[] = [];

      await bus.subscribe("link-clicked", "worker-a", async (m) => {
        got.push(`a:${(m.payload as { code: string }).code}`);
      });
      await bus.subscribe("link-clicked", "worker-b", async (m) => {
        got.push(`b:${(m.payload as { code: string }).code}`);
      });

      await bus.emit("link-clicked", { code: "abc" });
      await bus.drain();

      expect(got).toHaveLength(1);
      expect(got[0] === "a:abc" || got[0] === "b:abc").toBe(true);
    });

    test("once: retries+1 attempts then dead-letter when deadLetter: true", async () => {
      const once = signal.once("flaky", { retries: 2, deadLetter: true });
      const bus = await openBus(driver, [once], setup?.() ?? {}, reset);
      let attempts = 0;
      await bus.subscribe("flaky", "c1", async () => {
        attempts += 1;
        throw new Error(`boom-${attempts}`);
      });

      await bus.emit("flaky", { x: 1 });
      await bus.drain();

      // attempts > retries ⇒ retries + 1 total handler invocations.
      expect(attempts).toBe(3);
      const dlq = await bus.deadLetters("flaky");
      expect(dlq).toHaveLength(1);
      expect(dlq[0]!.failures.map((f) => f.attempt)).toEqual([1, 2, 3]);
    });

    test("once: deadLetter: false marks delivered after exhausting retries", async () => {
      const once = signal.once("flaky-drop", { retries: 1, deadLetter: false });
      const bus = await openBus(driver, [once], setup?.() ?? {}, reset);
      let attempts = 0;
      await bus.subscribe("flaky-drop", "c1", async () => {
        attempts += 1;
        throw new Error("nope");
      });

      await bus.emit("flaky-drop", { x: 1 });
      await bus.drain();

      expect(attempts).toBe(2);
      expect(await bus.deadLetters("flaky-drop")).toHaveLength(0);
      const stats = await bus.inspect("flaky-drop");
      expect(stats[0]?.dead).toBe(0);
      expect(stats[0]?.delivered).toBe(1);
    });

    test("broadcast: every subscriber receives its own copy", async () => {
      const bcast = signal.broadcast("news");
      const bus = await openBus(driver, [bcast], setup?.() ?? {}, reset);
      const a: unknown[] = [];
      const b: unknown[] = [];
      await bus.subscribe("news", "sub-a", async (m) => {
        a.push(m.payload);
      });
      await bus.subscribe("news", "sub-b", async (m) => {
        b.push(m.payload);
      });

      await bus.emit("news", { headline: "hi" });
      await bus.drain();

      expect(a).toEqual([{ headline: "hi" }]);
      expect(b).toEqual([{ headline: "hi" }]);
    });

    test("live: late subscriber replays full retained history (unbounded)", async () => {
      // Shape matches Skyport seat-feed.
      const live = signal.live("seat-feed", { optional: true });
      const bus = await openBus(driver, [live], setup?.() ?? {}, reset);

      await bus.emit("seat-feed", { seat: "12A" });
      await bus.emit("seat-feed", { seat: "12B" });
      await bus.emit("seat-feed", { seat: "12C" });
      await bus.drain();

      const late = await takeLivePayloads(bus.live("seat-feed"), 3);

      // All retained live messages replay — not the Console recentLive cap of 50.
      expect(late).toEqual([{ seat: "12A" }, { seat: "12B" }, { seat: "12C" }]);
    });

    test("live: maxCount keeps the newest N", async () => {
      const live = signal.live("seat-feed", { optional: true, retention: { maxCount: 2 } });
      const bus = await openBus(driver, [live], setup?.() ?? {}, reset);

      for (const seat of ["12A", "12B", "12C", "12D", "12E"]) {
        await bus.emit("seat-feed", { seat });
      }
      await bus.drain();

      const late = await takeLivePayloads(bus.live("seat-feed"), 2);
      expect(late).toEqual([{ seat: "12D" }, { seat: "12E" }]);
    });

    test("live: maxAge prunes on emit and on live() open", async () => {
      let t = 1_000;
      const live = signal.live("seat-feed", { optional: true, retention: { maxAge: "1s" } });
      const bus = await openBus(driver, [live], { now: () => t, ...(setup?.() ?? {}) }, reset);

      await bus.emit("seat-feed", { seat: "old" });
      await bus.drain();
      t += 2_000;
      await bus.emit("seat-feed", { seat: "new" });
      await bus.drain();

      const late = await takeLivePayloads(bus.live("seat-feed"), 1);
      expect(late).toEqual([{ seat: "new" }]);
    });

    test("live: afterId skips already-delivered events", async () => {
      const live = signal.live("seat-feed", { optional: true });
      const bus = await openBus(driver, [live], setup?.() ?? {}, reset);

      await bus.emit("seat-feed", { seat: "12A" });
      await bus.emit("seat-feed", { seat: "12B" });
      await bus.emit("seat-feed", { seat: "12C" });
      await bus.drain();

      const first = await takeLiveEvents(bus.live("seat-feed"), 3);
      expect(first.map((e) => e.payload)).toEqual([
        { seat: "12A" },
        { seat: "12B" },
        { seat: "12C" },
      ]);
      const rest = await takeLiveEvents(bus.live("seat-feed", { afterId: first[0]!.id }), 2);
      expect(rest.map((e) => e.payload)).toEqual([{ seat: "12B" }, { seat: "12C" }]);
    });

    test("live: unknown afterId throws OKE1210", async () => {
      const live = signal.live("seat-feed", { optional: true });
      const bus = await openBus(driver, [live], setup?.() ?? {}, reset);
      await bus.emit("seat-feed", { seat: "12A" });
      await bus.drain();

      const it = bus.live("seat-feed", { afterId: "missing" })[Symbol.asyncIterator]();
      try {
        await expect(it.next()).rejects.toMatchObject({ code: 1210 });
      } finally {
        await it.return?.();
      }
    });
  });
}
