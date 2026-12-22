/**
 * Redis signal driver — stream reply parsing, reclaim, and pub/sub fan-out.
 */

import { describe, expect, test } from "bun:test";
import { signal } from "../elements/signal.ts";
import type { SignalDecl } from "../elements/signal/declare.ts";
import { createSignalRedisFake, openRedisSignal } from "./signal-redis.ts";
import { SIGNAL_DEFAULT_LEASE_MS } from "./signal-types.ts";

function onceDecl(name: string, retries: number): Map<string, SignalDecl> {
  const decl = signal.once(name, { retries, deadLetter: true });
  return new Map([[decl.name, decl]]);
}

describe("redis once claim", () => {
  test("a claim whose lease lapsed is taken over, not before", async () => {
    let nowMs = 0;
    const now = () => nowMs;
    const redis = createSignalRedisFake();
    const name = "stuck-pending";
    const shared = { signals: onceDecl(name, 3), redis, compete: true as const, now };
    const a = await openRedisSignal({ ...shared, consumerId: "a" });
    const b = await openRedisSignal({ ...shared, consumerId: "b" });
    const started = Promise.withResolvers<void>();
    const hang = Promise.withResolvers<void>();
    const got: string[] = [];
    await a.subscribe(name, "a", async () => {
      started.resolve();
      await hang.promise;
    });
    await b.subscribe(name, "b", async () => {
      got.push("b");
    });
    await a.emit(name, { id: "1" });
    const draining = a.drain();
    await started.promise;
    await b.drain();
    expect(got).toEqual([]);
    nowMs += SIGNAL_DEFAULT_LEASE_MS;
    await b.drain();
    expect(got).toEqual(["b"]);
    hang.resolve();
    await draining;
    await a.close();
    await b.close();
  });

  test("retries 2 dead-letters after exactly 3 runs, keeping the key", async () => {
    const redis = createSignalRedisFake();
    const name = "always-fail";
    const bus = await openRedisSignal({
      signals: onceDecl(name, 2),
      redis,
      compete: true,
      consumerId: "a",
    });
    let calls = 0;
    await bus.subscribe(name, "a", async () => {
      calls += 1;
      throw new Error("nope");
    });
    await bus.emit(name, { id: "1" }, { key: "k1" });
    await bus.drain();
    await bus.drain();
    expect(calls).toBe(3);
    const stream = redis.streams.get(`oke:signal:${name}`);
    expect(stream?.[0]?.fields.orderingKey).toBe("k1");
    const dead = await bus.deadLetters(name);
    const fromStream = dead.filter((row) => row.id === stream?.[0]?.id);
    expect(fromStream).toHaveLength(1);
    expect(fromStream[0]?.attempts).toBe(3);
    expect(fromStream[0]?.key).toBe("k1");
    await bus.close();
  });

  test("an entry written without an ordering key is delivered as unkeyed", async () => {
    const redis = createSignalRedisFake();
    const name = "old-entry";
    const bus = await openRedisSignal({
      signals: onceDecl(name, 0),
      redis,
      compete: true,
      consumerId: "a",
    });
    const got: unknown[] = [];
    await bus.subscribe(name, "a", async (m) => {
      got.push([m.payload, m.key]);
    });
    await redis.xadd(`oke:signal:${name}`, "*", { payload: '{"id":"1"}', signal: name });
    await bus.drain();
    expect(got).toEqual([[{ id: "1" }, undefined]]);
    await bus.close();
  });
});

describe("redis broadcast and live", () => {
  test("delivers another origin, skips own origin, and accepts a legacy payload", async () => {
    const redis = createSignalRedisFake();
    const name = "news-relay";
    const decl = signal.broadcast(name, { optional: true });
    const bus = await openRedisSignal({
      signals: new Map([[decl.name, decl]]),
      redis,
      consumerId: "self",
    });
    const got: unknown[] = [];
    await bus.subscribe(name, "sub", async (msg) => {
      got.push(msg.payload);
    });

    await redis.publish(
      `oke:signal:bcast:${name}`,
      JSON.stringify({ __oke_env: 1, id: "m-other", origin: "other", payload: { n: 1 } }),
    );
    expect(got).toEqual([{ n: 1 }]);

    await redis.publish(
      `oke:signal:bcast:${name}`,
      JSON.stringify({ __oke_env: 1, id: "m-self", origin: "self", payload: { n: 2 } }),
    );
    expect(got).toEqual([{ n: 1 }]);

    await redis.publish(`oke:signal:bcast:${name}`, JSON.stringify({ n: 3 }));
    expect(got).toEqual([{ n: 1 }, { n: 3 }]);

    await bus.emit(name, { n: 4 });
    await bus.drain();
    expect(got).toEqual([{ n: 1 }, { n: 3 }, { n: 4 }]);
    const last = redis.published.at(-1);
    expect(last?.channel).toBe(`oke:signal:bcast:${name}`);
    expect(JSON.parse(last?.message ?? "null")).toMatchObject({
      __oke_env: 1,
      origin: "self",
      payload: { n: 4 },
    });
    await bus.close();
  });

  test("live pubsub delivers another origin and a legacy payload, and skips own origin", async () => {
    const redis = createSignalRedisFake();
    const name = "seat-relay";
    const decl = signal.live(name, { optional: true });
    const bus = await openRedisSignal({
      signals: new Map([[decl.name, decl]]),
      redis,
      consumerId: "self",
    });
    const iter = bus.live(name)[Symbol.asyncIterator]();
    const pending = iter.next();
    await Bun.sleep(0);

    await redis.publish(
      `oke:signal:live:${name}`,
      JSON.stringify({ __oke_env: 1, id: "live-other", origin: "other", payload: { n: 1 } }),
    );
    const first = await pending;
    expect(first.done).toBe(false);
    if (!first.done) expect(first.value).toEqual({ id: "live-other", payload: { n: 1 } });

    const skipped = iter.next();
    await redis.publish(
      `oke:signal:live:${name}`,
      JSON.stringify({ __oke_env: 1, id: "live-self", origin: "self", payload: { n: 2 } }),
    );
    await redis.publish(`oke:signal:live:${name}`, JSON.stringify({ n: 3 }));
    const third = await skipped;
    expect(third.done).toBe(false);
    if (!third.done) expect(third.value.payload).toEqual({ n: 3 });

    await iter.return?.();
    await bus.close();
  });
});
