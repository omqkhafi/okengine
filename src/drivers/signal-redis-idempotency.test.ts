/**
 * `emit(…, { idempotencyKey })` on the redis bus: one send for a key, from
 * whichever instance, also when the reply to the first send is lost. Runs on the
 * fake, and on a server when `OKE_TEST_REDIS_URL` is set.
 */

import { describe, expect, test } from "bun:test";

import { signal } from "../elements/signal/declare.ts";
import {
  createBunSignalRedisClient,
  createSignalRedisFake,
  openRedisSignal,
} from "./signal-redis.ts";
import type {
  SignalBus,
  SignalEmitOptions,
  SignalOpenOptions,
  SignalRedisClientLike,
} from "./signal-types.ts";

const url = process.env.OKE_TEST_REDIS_URL?.trim();

const variants: ReadonlyArray<{ name: string; client: () => () => SignalRedisClientLike }> = [
  {
    name: "fake",
    client: () => {
      const shared = createSignalRedisFake();
      return () => shared;
    },
  },
  ...(url ? [{ name: "redis", client: () => () => createBunSignalRedisClient(url) }] : []),
];

/** The client whose next keyed send lands and whose reply never arrives. */
function losesOneReply(client: SignalRedisClientLike): SignalRedisClientLike {
  const wire = client as SignalRedisClientLike & { emitOnce(send: unknown): Promise<unknown> };
  let lost = false;
  return {
    ...wire,
    async emitOnce(send: unknown) {
      const result = await wire.emitOnce(send);
      if (lost) return result;
      lost = true;
      throw new Error("Connection closed");
    },
  } as SignalRedisClientLike;
}

/** Drain until `count()` reaches `target`, then once more for anything extra. */
async function settle(buses: readonly SignalBus[], count: () => number, target: number) {
  const deadline = Date.now() + 5_000;
  while (count() < target && Date.now() < deadline) {
    for (const bus of buses) await bus.drain();
    await Bun.sleep(5);
  }
  await Bun.sleep(50);
  for (const bus of buses) await bus.drain();
}

for (const variant of variants) {
  describe(`redis emit idempotencyKey — ${variant.name}`, () => {
    /** Two instances on one server; the first loses the reply to its first keyed send. */
    async function twoInstances(
      decl: ReturnType<typeof signal.once>,
      run: (a: SignalBus, b: SignalBus, got: string[]) => Promise<void>,
      options: Partial<SignalOpenOptions> = {},
    ) {
      const client = variant.client();
      const signals = new Map([[decl.name, decl]]);
      const shared = { signals, compete: true as const, ...options };
      const first = client();
      const second = client();
      const a = await openRedisSignal({ ...shared, redis: losesOneReply(first), consumerId: "a" });
      const b = await openRedisSignal({ ...shared, redis: second, consumerId: "b" });
      const got: string[] = [];
      try {
        await run(a, b, got);
      } finally {
        await a.close();
        await b.close();
        for (const c of new Set([first, second])) {
          await (c as { close?(): Promise<void> }).close?.();
        }
      }
    }

    /** A name no earlier run used: the server keeps streams and keys. */
    const fresh = (kind: string) => `idem-${kind}-${crypto.randomUUID()}`;
    const key = { idempotencyKey: "order-1:placed" };

    for (const retryOn of ["a", "b"] as const) {
      test(`once: lost reply, retry on ${retryOn}: one entry, one delivery`, async () => {
        const decl = signal.once(fresh("once"));
        await twoInstances(decl, async (a, b, got) => {
          await a.subscribe(decl.name, "a", async () => void got.push("a"));
          await b.subscribe(decl.name, "b", async () => void got.push("b"));
          await expect(a.emit(decl.name, { id: 1 }, key)).rejects.toThrow("Connection closed");
          await (retryOn === "a" ? a : b).emit(decl.name, { id: 1 }, key);
          await settle([a, b], () => got.length, 1);
          expect(got).toHaveLength(1);
        });
      });

      for (const delivery of ["broadcast", "live"] as const) {
        test(`${delivery}: lost reply, retry on ${retryOn}: each subscriber once`, async () => {
          const decl = signal[delivery](fresh(delivery));
          await twoInstances(decl, async (a, b, got) => {
            if (delivery === "broadcast") {
              await a.subscribe(decl.name, "a", async () => void got.push("a"));
              await b.subscribe(decl.name, "b", async () => void got.push("b"));
            } else {
              for (const [name, bus] of [
                ["a", a],
                ["b", b],
              ] as const) {
                const feed = bus.live(decl.name)[Symbol.asyncIterator]();
                void (async () => {
                  for (let next = await feed.next(); !next.done; next = await feed.next()) {
                    got.push(name);
                  }
                })();
              }
              await Bun.sleep(20);
            }
            await expect(a.emit(decl.name, { id: 1 }, key)).rejects.toThrow("Connection closed");
            await (retryOn === "a" ? a : b).emit(decl.name, { id: 1 }, key);
            await settle([a, b], () => got.length, 2);
            expect(got.toSorted()).toEqual(["a", "b"]);
          });
        });
      }
    }

    test("the key is per tenant, principal and signal, and lasts idempotencyTtlMs", async () => {
      const decl = signal.once(fresh("scope"));
      const origin = (principal: string, tenant: string | null): SignalEmitOptions["origin"] => ({
        principal,
        tenant,
        request: "r",
      });
      await twoInstances(
        decl,
        async (_a, b, got) => {
          await b.subscribe(decl.name, "b", async () => void got.push("b"));
          const send = (principal: string, tenant: string) =>
            b.emit(decl.name, {}, { idempotencyKey: "same", origin: origin(principal, tenant) });
          await send("u1", "a");
          await send("u1", "a");
          await send("u2", "a");
          await send("u1", "b");
          await settle([b], () => got.length, 3);
          expect(got).toHaveLength(3);
          await Bun.sleep(300);
          await send("u1", "a");
          await settle([b], () => got.length, 4);
          expect(got).toHaveLength(4);
        },
        { idempotencyTtlMs: 200 },
      );
    });

    test("a transaction with a keyed and an unkeyed emit sends each once", async () => {
      const decl = signal.once(fresh("tx"));
      await twoInstances(decl, async (_a, b, got) => {
        await b.subscribe(decl.name, "b", async () => void got.push("b"));
        for (let attempt = 0; attempt < 2; attempt++) {
          const tx = await b.begin();
          await tx.emit(decl.name, { keyed: true }, key);
          await tx.emit(decl.name, { keyed: false });
          await tx.commit();
        }
        await settle([b], () => got.length, 3);
        expect(got).toHaveLength(3);
      });
    });
  });
}

test("redis refuses a window that is not a positive whole number of milliseconds", async () => {
  const signals = new Map();
  await expect(
    openRedisSignal({ signals, redis: createSignalRedisFake(), idempotencyTtlMs: 0 }),
  ).rejects.toThrow("idempotencyTtlMs");
});
