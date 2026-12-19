import { expect, test } from "bun:test";

import { postgresDriver, sharedPostgresClient } from "../../drivers/postgres.ts";
import { oke } from "../../kernel/app.ts";
import { flow, type AnyFlowDef } from "../../kernel/flow.ts";
import type { Binding } from "../../kernel/on.ts";
import { http } from "../../kernel/triggers.ts";
import { gate } from "../gate.ts";
import { computedCacheKey, createStoreCache, type StoreCache } from "./cache.ts";
import { sql } from "./declare.ts";
import { createStoreRuntime, type StoreRuntime } from "./runtime.ts";
import { applyEngineTables, isolatedPostgres } from "../../tables/test-helpers.ts";

/** This file's own database; the suites below skip without a server. */
const LIVE_PG = (await isolatedPostgres())?.url;
import {
  CACHE_INVALIDATE_CHANNEL,
  openCacheInvalidation,
  type CacheBusRedis,
  type CacheBusSql,
} from "./cache-bus.ts";

function hub(): { client: () => CacheBusRedis } {
  const subs = new Map<string, Set<(message: string) => void>>();
  return {
    client: () => ({
      async publish(channel, message) {
        const set = subs.get(channel);
        if (!set) return 0;
        for (const listener of [...set]) listener(message);
        return set.size;
      },
      async subscribe(channel, listener) {
        const set = subs.get(channel) ?? new Set<(message: string) => void>();
        subs.set(channel, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      },
    }),
  };
}

function seed(cache: StoreCache, resource: "sql:notes"): string {
  const key = computedCacheKey(resource);
  cache.set({ tier: 1, key, value: { n: 1 }, resources: [resource], expiresAt: null });
  return key;
}

test("redis invalidation drops the other instance and does not republish", async () => {
  const bus = hub();
  let publishA = 0;
  const redisA = bus.client();
  const publish = redisA.publish.bind(redisA);
  redisA.publish = async (channel, message) => {
    publishA += 1;
    return publish(channel, message);
  };
  const cacheA = createStoreCache();
  const cacheB = createStoreCache();
  const a = openCacheInvalidation(cacheA, { kind: "redis", redis: redisA, origin: "a" });
  const b = openCacheInvalidation(cacheB, { kind: "redis", redis: bus.client(), origin: "b" });
  await Promise.resolve();
  const key = seed(cacheA, "sql:notes");
  seed(cacheB, "sql:notes");
  b.publish(["sql:notes"]);
  await Promise.resolve();
  expect(cacheA.get(key)).toBeUndefined();
  expect(cacheB.get<{ n: number }>(key)).toEqual({ n: 1 });
  expect(publishA).toBe(0);
  expect(CACHE_INVALIDATE_CHANNEL).toBe("oke:cache:invalidate");
  await a.stop();
  await b.stop();
});

test("postgres invalidation is polled once and skips the sender", async () => {
  const rows: Array<{ id: string; resource: string; origin: string; created_at: number }> = [];
  let now = 1_000_000;
  const sql = (): CacheBusSql => ({
    async exec(statement, params) {
      if (statement.startsWith("CREATE")) return { changes: 0 };
      if (statement.startsWith("INSERT")) {
        rows.push({
          id: String(params?.[0]),
          resource: String(params?.[1]),
          origin: String(params?.[2]),
          created_at: now,
        });
        return { changes: 1 };
      }
      if (statement.startsWith("DELETE")) {
        const cutoff = Number(params?.[0]);
        for (let i = rows.length - 1; i >= 0; i--) {
          if (rows[i]!.created_at < cutoff) rows.splice(i, 1);
        }
        return { changes: 0 };
      }
      throw new Error(`unmatched ${statement}`);
    },
    async query(statement) {
      if (statement.includes("cache_clock")) {
        return [{ db_now: now }, ...rows.map((row) => ({ ...row, db_now: now }))];
      }
      if (statement.includes("to_regclass")) return [{ found: "oke_cache_invalidations" }];
      if (statement.includes("db_now")) return [{ db_now: now }];
      if (statement.includes("oke_instances")) return [{ n: 1 }];
      if (statement.includes("FROM oke_cache_invalidations"))
        return rows.map((row) => ({ ...row }));
      throw new Error(`unmatched ${statement}`);
    },
  });
  const cacheA = createStoreCache();
  const cacheB = createStoreCache();
  const a = openCacheInvalidation(cacheA, {
    kind: "postgres",
    origin: "a",
    sql: async () => sql(),
  });
  const b = openCacheInvalidation(cacheB, {
    kind: "postgres",
    origin: "b",
    sql: async () => sql(),
  });
  await a.poll();
  await b.poll();
  const key = seed(cacheA, "sql:notes");
  seed(cacheB, "sql:notes");
  now += 5;
  b.publish(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await a.poll();
  await b.poll();
  expect(cacheA.get(key)).toBeUndefined();
  expect(cacheB.get<{ n: number }>(key)).toEqual({ n: 1 });
  await a.stop();
  await b.stop();
});

test("a row that already exists at open is not applied, and the first later poll is", async () => {
  const rows: Array<{ id: string; resource: string; origin: string; created_at: number }> = [
    { id: "old", resource: "sql:notes", origin: "b", created_at: 1_000 },
  ];
  let now = 1_000;
  const sql = (): CacheBusSql => ({
    async exec(statement, params) {
      if (statement.startsWith("CREATE")) return { changes: 0 };
      if (statement.startsWith("INSERT")) {
        rows.push({
          id: String(params?.[0]),
          resource: String(params?.[1]),
          origin: String(params?.[2]),
          created_at: now,
        });
        return { changes: 1 };
      }
      if (statement.startsWith("DELETE")) return { changes: 0 };
      throw new Error(`unmatched ${statement}`);
    },
    async query(statement) {
      if (statement.includes("cache_clock")) {
        return [{ db_now: now }, ...rows.map((row) => ({ ...row, db_now: now }))];
      }
      if (statement.includes("to_regclass")) return [{ found: "oke_cache_invalidations" }];
      if (statement.includes("db_now")) return [{ db_now: now }];
      if (statement.includes("oke_instances")) return [{ n: 1 }];
      if (statement.includes("FROM oke_cache_invalidations"))
        return rows.map((row) => ({ ...row }));
      throw new Error(`unmatched ${statement}`);
    },
  });
  const cacheA = createStoreCache();
  const key = seed(cacheA, "sql:notes");
  const a = openCacheInvalidation(cacheA, {
    kind: "postgres",
    origin: "a",
    sql: async () => sql(),
  });
  await a.poll();
  expect(cacheA.get<{ n: number }>(key)).toEqual({ n: 1 });
  now += 5;
  rows.push({ id: "new", resource: "sql:notes", origin: "b", created_at: now });
  await a.poll();
  expect(cacheA.get(key)).toBeUndefined();
  await a.stop();
});

test("a single instance and an uncached resource write no rows, and a second instance batches", async () => {
  const inserts: Array<{ sql: string; params: readonly unknown[] }> = [];
  const sqlFor = (alive: number): (() => CacheBusSql) => {
    return () => ({
      async exec(statement, params) {
        if (statement.startsWith("INSERT")) inserts.push({ sql: statement, params: params ?? [] });
        return { changes: 0 };
      },
      async query(statement) {
        if (statement.includes("to_regclass")) return [{ found: "oke_cache_invalidations" }];
        if (statement.includes("cache_clock")) return [{ db_now: 1 }];
        if (statement.includes("db_now")) return [{ db_now: 1 }];
        if (statement.includes("oke_instances")) return [{ n: alive }];
        if (statement.includes("oke_cache_invalidations")) return [];
        throw new Error(`unmatched ${statement}`);
      },
    });
  };
  let aloneBus!: ReturnType<typeof openCacheInvalidation>;
  const alone = createStoreCache({
    fanout: (resources) => {
      aloneBus.publish(resources);
    },
  });
  aloneBus = openCacheInvalidation(alone, {
    kind: "postgres",
    origin: "self",
    sql: async () => sqlFor(0)(),
  });
  await aloneBus.poll();
  alone.invalidate(["sql:notes"]);
  alone.set({
    tier: 1,
    key: "held",
    value: 1,
    resources: ["sql:notes"],
    expiresAt: null,
  });
  alone.invalidate(["sql:notes"]);
  let peerBus!: ReturnType<typeof openCacheInvalidation>;
  const peer = createStoreCache({
    fanout: (resources) => {
      peerBus.publish(resources);
    },
  });
  peerBus = openCacheInvalidation(peer, {
    kind: "postgres",
    origin: "self",
    sql: async () => sqlFor(1)(),
  });
  await peerBus.poll();
  peer.set({ tier: 1, key: "a", value: 1, resources: ["sql:notes"], expiresAt: null });
  peer.set({ tier: 1, key: "b", value: 2, resources: ["sql:orders"], expiresAt: null });
  peer.invalidate(["sql:notes", "sql:orders"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(1);
  expect(inserts[0]?.sql).toBe(
    "INSERT INTO oke_cache_invalidations (id, resource, origin) VALUES (?, ?, ?), (?, ?, ?)",
  );
  expect(inserts[0]?.params[1]).toBe("sql:notes");
  expect(inserts[0]?.params[4]).toBe("sql:orders");
  await aloneBus.stop();
  await peerBus.stop();
});

test("a missing or stale registry still publishes", async () => {
  const inserts: string[] = [];
  let missing = true;
  let clock = 0;
  const sql = (): CacheBusSql => ({
    async exec(statement) {
      if (statement.startsWith("INSERT")) inserts.push(statement);
      return { changes: 0 };
    },
    async query(statement) {
      if (statement.includes("to_regclass")) return [{ found: "oke_cache_invalidations" }];
      if (statement.includes("cache_clock") || statement.includes("db_now")) return [{ db_now: 1 }];
      if (statement.includes("oke_instances")) {
        if (missing) throw Object.assign(new Error("undefined_table"), { code: "42P01" });
        return [{ n: 0 }];
      }
      if (statement.includes("oke_cache_invalidations")) return [];
      throw new Error(`unmatched ${statement}`);
    },
  });
  let bus!: ReturnType<typeof openCacheInvalidation>;
  const cache = createStoreCache({
    fanout: (resources) => {
      bus.publish(resources);
    },
  });
  bus = openCacheInvalidation(cache, {
    kind: "postgres",
    origin: "self",
    now: () => clock,
    sql: async () => sql(),
  });
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(1);

  missing = false;
  inserts.length = 0;
  await bus.poll();
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(0);

  clock += 1_001;
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(1);
  await bus.stop();
});

test("a peer that appears inside the poll window is published, and an expired peer does not latch the skip", async () => {
  const inserts: string[] = [];
  let peers = 0;
  let clock = 0;
  const sql = (): CacheBusSql => ({
    async exec(statement) {
      if (statement.startsWith("INSERT")) inserts.push(statement);
      return { changes: 0 };
    },
    async query(statement) {
      if (statement.includes("to_regclass")) return [{ found: "oke_cache_invalidations" }];
      if (statement.includes("cache_clock") || statement.includes("db_now")) return [{ db_now: 1 }];
      if (statement.includes("oke_instances")) return [{ n: peers }];
      if (statement.includes("oke_cache_invalidations")) return [];
      throw new Error(`unmatched ${statement}`);
    },
  });
  let bus!: ReturnType<typeof openCacheInvalidation>;
  const cache = createStoreCache({
    fanout: (resources) => {
      bus.publish(resources);
    },
  });
  bus = openCacheInvalidation(cache, {
    kind: "postgres",
    origin: "self",
    now: () => clock,
    sql: async () => sql(),
  });
  await bus.poll();
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(0);

  peers = 1;
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(1);

  peers = 0;
  inserts.length = 0;
  await bus.poll();
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(0);

  peers = 1;
  cache.invalidate(["sql:notes"]);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(inserts).toHaveLength(1);
  await bus.stop();
});

test.skipIf(!LIVE_PG)(
  "two postgres runtimes drop a cached read within 2s when the scheduler is off",
  async () => {
    const url = LIVE_PG!;
    const admin = sharedPostgresClient(url);
    // The engine tables are what a migration leaves; the runtime creates none.
    const engine = await applyEngineTables(url);
    await admin.unsafe(`DELETE FROM oke_instances WHERE id = 'peer'`);
    const db = sql("db");
    let reads = 0;
    const read = flow("cache.poll.read", {
      effects: { reads: ["sql:db"] },
      do: () => {
        reads += 1;
        return { n: reads };
      },
    });
    const write = flow("cache.poll.write", {
      effects: { writes: ["sql:db"] },
      do: () => ({ ok: true as const }),
    });
    const storeFor = (origin: string): StoreRuntime => {
      let store!: StoreRuntime;
      store = createStoreRuntime({
        drivers: { sql: postgresDriver },
        sql: { db: { name: "db", primary: { url } } },
        cacheBus: { kind: "postgres", origin, sql: () => store.primarySql() },
      });
      store.register?.(db);
      return store;
    };
    const appFor = (name: string, origin: string, bindings: Binding[]) =>
      oke({
        name,
        env: "test",
        autoBoot: false,
        startScheduler: false,
        stores: [db],
        bindings,
        gate: { unguardedHttp: "allow", policies: [gate.public] },
        elements: { store: storeFor(origin) },
      });
    const appA = appFor("cache-poll-a", "a", [
      { trigger: http.get("/read").public(), flow: read as AnyFlowDef },
    ]);
    let appB: ReturnType<typeof appFor> | undefined;
    try {
      await appA.boot();
      expect((await appA.fetch(new Request("http://127.0.0.1/read"))).status).toBe(200);
      expect((await appA.fetch(new Request("http://127.0.0.1/read"))).status).toBe(200);
      expect(reads).toBe(1);
      await admin.unsafe(
        `INSERT INTO oke_instances (id, started_at, heartbeat_at, lease_expires_at, env, pid) VALUES ('peer', 1, 1, 9999999999999, 'test', 1) ON CONFLICT (id) DO UPDATE SET lease_expires_at = EXCLUDED.lease_expires_at`,
      );
      appB = appFor("cache-poll-b", "b", [
        { trigger: http.post("/write").public(), flow: write as AnyFlowDef },
      ]);
      await appB.boot();
      expect(
        (
          await appB.fetch(
            new Request("http://127.0.0.1/write", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            }),
          )
        ).status,
      ).toBe(200);
      const deadline = Date.now() + 2_000;
      let dropped = false;
      while (Date.now() < deadline) {
        await appA.fetch(new Request("http://127.0.0.1/read"));
        if (reads >= 2) {
          dropped = true;
          break;
        }
        await Bun.sleep(50);
      }
      expect(dropped).toBe(true);
    } finally {
      await appA.stop();
      await appB?.stop();
      await engine.close();
    }
  },
  10_000,
);

test.skipIf(!LIVE_PG)(
  "a peer registered inside the last poll still drops a cached read within 2s",
  async () => {
    const url = LIVE_PG!;
    const admin = sharedPostgresClient(url);
    // The engine tables are what a migration leaves; the runtime creates none.
    const engine = await applyEngineTables(url);
    await admin.unsafe(`DELETE FROM oke_instances WHERE id = 'peer-window'`);
    await admin.unsafe(
      `INSERT INTO oke_instances (id, started_at, heartbeat_at, lease_expires_at, env, pid) VALUES ('peer-window', 1, 1, 1, 'test', 1)`,
    );
    const db = sql("db");
    let reads = 0;
    const read = flow("cache.window.read", {
      effects: { reads: ["sql:db"] },
      do: () => {
        reads += 1;
        return { n: reads };
      },
    });
    const write = flow("cache.window.write", {
      effects: { writes: ["sql:db"] },
      do: () => ({ ok: true as const }),
    });
    const storeFor = (origin: string): StoreRuntime => {
      let store!: StoreRuntime;
      store = createStoreRuntime({
        drivers: { sql: postgresDriver },
        sql: { db: { name: "db", primary: { url } } },
        cacheBus: { kind: "postgres", origin, sql: () => store.primarySql() },
      });
      store.register?.(db);
      return store;
    };
    const storeA = storeFor("window-reader");
    const storeB = storeFor("window-writer");
    const appA = oke({
      name: "cache-window-a",
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [db],
      bindings: [{ trigger: http.get("/read").public(), flow: read as AnyFlowDef }],
      gate: { unguardedHttp: "allow", policies: [gate.public] },
      elements: { store: storeA },
    });
    const appB = oke({
      name: "cache-window-b",
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [db],
      bindings: [{ trigger: http.post("/write").public(), flow: write as AnyFlowDef }],
      gate: { unguardedHttp: "allow", policies: [gate.public] },
      elements: { store: storeB },
    });
    try {
      await appA.boot();
      await appB.boot();
      expect((await appA.fetch(new Request("http://127.0.0.1/read"))).status).toBe(200);
      expect((await appA.fetch(new Request("http://127.0.0.1/read"))).status).toBe(200);
      expect(reads).toBe(1);
      await storeB.pollCacheInvalidations();
      await admin.unsafe(
        `UPDATE oke_instances SET lease_expires_at = 9999999999999, heartbeat_at = 9999999999999 WHERE id = 'peer-window'`,
      );
      expect(
        (
          await appB.fetch(
            new Request("http://127.0.0.1/write", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
            }),
          )
        ).status,
      ).toBe(200);
      const deadline = Date.now() + 2_000;
      let dropped = false;
      while (Date.now() < deadline) {
        await appA.fetch(new Request("http://127.0.0.1/read"));
        if (reads >= 2) {
          dropped = true;
          break;
        }
        await Bun.sleep(20);
      }
      expect(dropped).toBe(true);
    } finally {
      await appA.stop();
      await appB.stop();
      await admin.unsafe(`DELETE FROM oke_instances WHERE id = 'peer-window'`);
      await admin.unsafe(`DELETE FROM oke_cache_invalidations WHERE origin = 'window-writer'`);
      await engine.close();
    }
  },
  10_000,
);

if (!LIVE_PG) {
  test("skip: postgres cache poll (set OKE_TEST_POSTGRES_URL or OKE_TEST_POSTGRES=1 + DATABASE_URL)", () => {
    expect(LIVE_PG).toBeUndefined();
  });
}
