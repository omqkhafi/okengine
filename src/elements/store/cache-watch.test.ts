/**
 * Cross-instance cache invalidation follows OKModel `watch()` wakes.
 *
 * The first suite reads the subscription logic against a fake client: which
 * tables it follows, what a wake drops, and how it stops. The second runs two
 * app instances on one PostgreSQL (`OKE_TEST_POSTGRES_URL`): a write on A
 * through a flow, through raw SQL, and through the Console path each drops B's
 * cached read; a dropped listen connection drops it on reconnect; a store whose
 * table has no `watch()` stays TTL-only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { watch, type WatchWake } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { postgresDriver } from "../../drivers/postgres.ts";
import { openConsoleData } from "../../console/server/console-db.ts";
import { oke } from "../../kernel/app.ts";
import { flow, type AnyFlowDef } from "../../kernel/flow.ts";
import type { Binding } from "../../kernel/on.ts";
import { http } from "../../kernel/triggers.ts";
import { isolatedPostgres } from "../../tables/test-helpers.ts";
import { gate } from "../gate.ts";
import { watchCachedTables } from "./cache-watch.ts";
import { sql } from "./declare.ts";
import { createStoreRuntime, type StoreRuntime } from "./runtime.ts";

const tenancy = columnTenancy({ key: "tenantId", type: "text" });

const notes = table(
  "notes",
  { id: t.text().primaryKey(), body: t.text() },
  { tenancy: global("test"), watch: watch() },
);
const quiet = table(
  "quiet",
  { id: t.text().primaryKey(), body: t.text() },
  { tenancy: global("test"), watch: watch({ notify: false }) },
);
const legacy = table(
  "legacy",
  { id: t.text().primaryKey(), body: t.text() },
  { tenancy: global("test") },
);

describe("watchCachedTables", () => {
  const fakeClient = () => {
    const handlers = new Map<string, (wake: WatchWake) => unknown>();
    const state: { now: "push" | "poll" } = { now: "poll" };
    const stopped: string[] = [];
    const api = (name: string) => ({
      watch: (_options: unknown, handler: (wake: WatchWake) => unknown) => {
        handlers.set(name, handler);
        return {
          get state() {
            return state.now;
          },
          stop: async () => void stopped.push(name),
        };
      },
    });
    return {
      handlers,
      state,
      stopped,
      client: { notes: api("notes"), quiet: api("quiet"), legacy: api("legacy") },
    };
  };
  const built = schema({ tables: [notes, quiet, legacy], tenancy });

  test("follows watched application tables, and lists the rest as TTL-only", () => {
    const fake = fakeClient();
    const dropped: string[][] = [];
    const watches = watchCachedTables({
      store: "app",
      schema: built,
      client: fake.client,
      acceptRemote: (resources) => void dropped.push([...resources]),
    });
    expect(watches.watched).toEqual(["notes"]);
    expect(watches.ttlOnly).toEqual(["quiet", "legacy"]);
    expect([...fake.handlers.keys()]).toEqual(["notes"]);
    fake.handlers.get("notes")!({ cause: "start" });
    fake.handlers.get("notes")!({ cause: "notify" });
    expect(dropped).toEqual([["sql:app"], ["sql:app"]]);
  });

  test("a floor run drops nothing while the watch pushes, and drops while it polls", () => {
    const fake = fakeClient();
    let drops = 0;
    watchCachedTables({
      store: "app",
      schema: built,
      client: fake.client,
      acceptRemote: () => void drops++,
    });
    const wake = fake.handlers.get("notes")!;
    fake.state.now = "push";
    wake({ cause: "floor" });
    expect(drops).toBe(0);
    for (const cause of ["start", "notify", "reconnect"] as const) wake({ cause });
    expect(drops).toBe(3);
    fake.state.now = "poll";
    wake({ cause: "floor" });
    expect(drops).toBe(4);
  });

  test("asks an unscoped client when the schema has tenancy", async () => {
    const fake = fakeClient();
    const reasons: string[] = [];
    const watches = watchCachedTables({
      store: "app",
      schema: built,
      client: {
        unscoped: (reason: string) => {
          reasons.push(reason);
          return fake.client;
        },
      },
      acceptRemote: () => {},
    });
    expect(reasons).toHaveLength(1);
    expect(watches.watched).toEqual(["notes"]);
    await watches.stop();
    expect(fake.stopped).toEqual(["notes"]);
    await watches.stop();
    expect(fake.stopped).toEqual(["notes"]);
  });

  test("ready waits for each watch's first run, which is when it hears writes", async () => {
    const listening = Promise.withResolvers<void>();
    const watches = watchCachedTables({
      store: "app",
      schema: built,
      client: {
        notes: { watch: () => ({ run: () => listening.promise, stop: async () => {} }) },
      },
      acceptRemote: () => {},
    });
    let ready = false;
    void watches.ready.then(() => (ready = true));
    await Bun.sleep(0);
    expect(ready).toBe(false);
    listening.resolve();
    await watches.ready;
    expect(ready).toBe(true);
  });

  test("a client without the table's watch, or a watch that throws, is TTL-only and reported", () => {
    const errors: string[] = [];
    const watches = watchCachedTables({
      store: "app",
      schema: built,
      client: {
        notes: {
          watch: () => {
            throw new Error("no listen");
          },
        },
      },
      acceptRemote: () => {},
      onError: (_error, table) => void errors.push(table),
    });
    expect(watches.watched).toEqual([]);
    expect(watches.ttlOnly).toEqual(["notes", "quiet", "legacy"]);
    expect(errors).toEqual(["notes"]);
  });
});

/** This file's own database; the suite below skips without a server. */
const LIVE_PG = (await isolatedPostgres())?.url;

describe.skipIf(!LIVE_PG)("two instances on one PostgreSQL", () => {
  const url = LIVE_PG!;
  const app = sql("app", { schema: schema({ tables: [notes], tenancy }) });
  const old = sql("old", { schema: schema({ tables: [legacy], tenancy }) });
  /** Long: a drop inside a test is a wake, never an expiry. */
  const LONG_TTL_MS = 120_000;
  /** Short, for the TTL-only case. */
  const TTL_MS = 2_500;

  /** One instance: its own runtime, a cached read of each store, and a write flow. */
  function instance(name: string, ttlMs: number) {
    const reads = { app: 0, old: 0 };
    const readApp = flow(`${name}.read`, {
      effects: { reads: ["sql:app"] },
      do: async (_input: unknown, fx) => {
        reads.app += 1;
        const { notes: rows } = fx.store(app);
        return { rows: (await rows.find({ limit: 50 })).map((row) => row.body).sort() };
      },
    });
    const readOld = flow(`${name}.read-old`, {
      effects: { reads: ["sql:old"] },
      do: async (_input: unknown, fx) => {
        reads.old += 1;
        const { legacy: rows } = fx.store(old);
        return { rows: (await rows.find({ limit: 50 })).map((row) => row.body).sort() };
      },
    });
    const write = flow(`${name}.write`, {
      effects: { writes: ["sql:app"] },
      do: async (input: { id: string; body: string }, fx) => {
        const { notes: rows } = fx.store(app);
        await rows.insert({ id: input.id, body: input.body });
        return { ok: true as const };
      },
    });
    const bindings: Binding[] = [
      { trigger: http.get("/read").public(), flow: readApp as AnyFlowDef },
      { trigger: http.get("/read-old").public(), flow: readOld as AnyFlowDef },
      { trigger: http.post("/write").public(), flow: write as AnyFlowDef },
    ];
    let runtime!: StoreRuntime;
    const host = oke({
      name,
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [app, old],
      bindings,
      gate: { unguardedHttp: "allow", policies: [gate.public] },
      elements: {
        store: (runtime = createStoreRuntime({
          drivers: { sql: postgresDriver },
          sql: {
            app: { name: "app", primary: { url } },
            old: { name: "old", primary: { url } },
          },
          modelAdapter: "bun",
          cacheDefaultTtlMs: ttlMs,
        })),
      },
    });
    const get = async (path: string): Promise<string[]> => {
      const res = await host.fetch(new Request(`http://127.0.0.1${path}`));
      const body = (await res.json()) as { data?: { rows?: string[] } };
      if (!body.data?.rows) throw new Error(`${path} answered ${res.status}`);
      return body.data.rows;
    };
    return {
      host,
      reads,
      runtime,
      read: () => get("/read"),
      readOld: () => get("/read-old"),
      async write(id: string, body: string) {
        const res = await host.fetch(
          new Request("http://127.0.0.1/write", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, body }),
          }),
        );
        expect(res.status).toBe(200);
      },
    };
  }

  /** Poll until `check` holds; fails after `ms`. */
  async function until(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(20);
    }
    expect(await check()).toBe(true);
  }

  let harness: { close(): Promise<void> } | undefined;
  beforeAll(async () => {
    harness = await testing(openBun({ url }), {
      schema: schema({ tables: [notes, legacy], tenancy }),
    });
  });
  afterAll(async () => {
    await harness?.close();
  });

  async function withInstances(
    fn: (a: ReturnType<typeof instance>, b: ReturnType<typeof instance>) => Promise<void>,
    ttlMs: number = LONG_TTL_MS,
  ): Promise<void> {
    const admin = new Bun.SQL(url, { max: 1 });
    await admin.unsafe(`DELETE FROM notes`);
    await admin.unsafe(`DELETE FROM legacy`);
    const a = instance("cache-watch-a", ttlMs);
    const b = instance("cache-watch-b", ttlMs);
    try {
      await a.host.boot();
      await b.host.boot();
      await fn(a, b);
    } finally {
      await a.host.stop();
      await b.host.stop();
      await admin.close();
    }
  }

  test("a write on A through a flow drops B's cached read", async () => {
    await withInstances(async (a, b) => {
      expect(await b.read()).toEqual([]);
      expect(await b.read()).toEqual([]);
      expect(b.reads.app).toBe(1);
      await a.write("1", "from-a");
      await until(async () => (await b.read()).includes("from-a"));
    });
  });

  test("raw SQL drops B's cached read", async () => {
    await withInstances(async (a, b) => {
      expect(await b.read()).toEqual([]);
      const admin = new Bun.SQL(url, { max: 1 });
      try {
        await admin.unsafe(`INSERT INTO notes (id, body) VALUES ('raw', 'raw-sql')`);
      } finally {
        await admin.close();
      }
      await until(async () => (await b.read()).includes("raw-sql"));
      expect(a.reads.app).toBe(0);
    });
  });

  test("the Console path (its own connection, and its app-role transaction) drops B's cached read", async () => {
    const admin = new Bun.SQL(url, { max: 1 });
    const role = `watch_app_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    await admin.unsafe(`CREATE ROLE ${role} NOLOGIN`);
    await admin.unsafe(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}`);
    const consoleData = await openConsoleData(url, role);
    try {
      await withInstances(async (_a, b) => {
        expect(await b.read()).toEqual([]);
        await consoleData.connection.exec(
          `INSERT INTO notes (id, body) VALUES ('console', 'console-direct')`,
        );
        await until(async () => (await b.read()).includes("console-direct"));
        await consoleData.asApp((tx) =>
          tx.exec(`INSERT INTO notes (id, body) VALUES ('as-app', 'console-as-app')`),
        );
        await until(async () => (await b.read()).includes("console-as-app"));
      });
    } finally {
      await consoleData.close();
      await admin.unsafe(`DROP OWNED BY ${role}`);
      await admin.unsafe(`DROP ROLE ${role}`);
      await admin.close();
    }
  });

  test("a dropped listen connection drops B's cached read once it reconnects", async () => {
    await withInstances(async (_a, b) => {
      expect(await b.read()).toEqual([]);
      const admin = new Bun.SQL(url, { max: 1 });
      try {
        // Which backend listens is not visible from `pg_stat_activity`, so every
        // other connection to this database goes, the listen connections with them.
        await admin.unsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`,
        );
        // The wake for this row can be lost with the connection.
        await admin.unsafe(`INSERT INTO notes (id, body) VALUES ('gap', 'written-in-the-gap')`);
        await until(async () => {
          try {
            return (await b.read()).includes("written-in-the-gap");
          } catch {
            return false; // a pooled connection that was just closed
          }
        }, 20_000);
      } finally {
        await admin.close();
      }
    });
  }, 40_000);

  test("a store whose table has no watch() stays TTL-only", async () => {
    await withInstances(async (_a, b) => {
      expect(await b.readOld()).toEqual([]);
      expect(await b.readOld()).toEqual([]);
      expect(b.reads.old).toBe(1);
      const admin = new Bun.SQL(url, { max: 1 });
      try {
        await admin.unsafe(`INSERT INTO legacy (id, body) VALUES ('1', 'ttl-only')`);
      } finally {
        await admin.close();
      }
      await Bun.sleep(1_000);
      expect(await b.readOld()).toEqual([]);
      expect(b.reads.old).toBe(1);
      await until(async () => (await b.readOld()).includes("ttl-only"), TTL_MS + 3_000);
      expect(b.reads.old).toBe(2);
    }, TTL_MS);
  });
});

if (!LIVE_PG) {
  test("OKE_TEST_POSTGRES_URL is unset, so the two-instance suite is skipped", () => {
    expect(LIVE_PG).toBeUndefined();
  });
}
