/**
 * `fx.live(s.tasks, { query })`: a live read over SSE.
 *
 * Real OKModel on PGlite (in-process) and, when `OKE_TEST_POSTGRES_URL` is set,
 * on PostgreSQL through Bun.sql. Writes go through the same OKModel client, so
 * the database's own triggers wake the watch.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import { postgresDriver } from "../drivers/postgres.ts";
import { store } from "../elements/store/declare.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import type { Effects } from "../manifest/types.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { leaseSharedModelDb, type SharedModelLease } from "../test/shared-model-db.ts";
import { withAbortSignal } from "./abort-scope.ts";
import { oke } from "./app.ts";
import { flow, type AnyFlowDef } from "./flow.ts";
import {
  createFx,
  createFxContext,
  isSseFrame,
  type CreateFxOptions,
  type Fx,
  type JsonStreamResult,
} from "./fx.ts";
import { closeLiveReads, openLiveReads } from "./live-read.ts";
import { http } from "./triggers.ts";

const tasks = table(
  "tasks",
  { id: t.identity(), title: t.text(), done: t.boolean().default(false) },
  { watch: watch() },
);
const notices = table(
  "notices",
  { id: t.identity(), title: t.text() },
  { tenancy: global("shared by every tenant"), watch: watch() },
);
const quiet = table("quiet", { id: t.identity(), title: t.text() });
const appSchema = schema({
  tables: [tasks, notices, quiet],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});
const db = store.sql("db", { schema: appSchema });

const { sql: _sql, ...memoryOthers } = memoryDrivers;
const ALL: Effects = { reads: ["sql:tasks"], writes: ["sql:tasks"] };
const PG = (await isolatedPostgres())?.url;

interface Frame {
  readonly id: string;
  readonly rows: readonly { readonly title: string }[];
}

/** One stream's frames, one at a time, with a way to see that none arrives. */
function reader(stream: JsonStreamResult) {
  const iterator = stream.chunks[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<unknown>> | undefined;
  const pull = () => (pending ??= iterator.next());
  return {
    async next(): Promise<Frame> {
      const step = await Promise.race([
        pull(),
        Bun.sleep(5_000).then(() => {
          throw new Error("no frame within 5s");
        }),
      ]);
      pending = undefined;
      if (step.done === true || !isSseFrame(step.value)) throw new Error("stream ended");
      const { id, data } = step.value as unknown as { id: string; data: { rows: Frame["rows"] } };
      return { id, rows: data.rows };
    },
    /** True when no frame arrives for `ms`. */
    async silent(ms = 400): Promise<boolean> {
      return Promise.race([pull().then(() => false), Bun.sleep(ms).then(() => true)]);
    },
    async done(): Promise<boolean> {
      return (await pull()).done === true;
    },
    close: () => stream.cancel?.(),
  };
}

const titles = (frame: Frame) => frame.rows.map((row) => row.title);

/** A store runtime on the shared in-process PGlite, which delivers notifications. */
async function pgliteRuntime(): Promise<{ runtime: StoreRuntime; lease: SharedModelLease }> {
  const lease = await leaseSharedModelDb([appSchema]);
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver, ...memoryOthers },
    sqlUrl: "memory://",
    modelConnect: async () => lease.connect,
  });
  return { runtime, lease };
}

const variants = [
  { name: "pglite", url: undefined },
  ...(PG ? [{ name: "postgres", url: PG }] : []),
];

for (const variant of variants) {
  describe(`fx.live(table, { query }), ${variant.name}`, () => {
    let cleanup: () => Promise<void> | void;
    let runtime: StoreRuntime;

    beforeAll(async () => {
      if (variant.url === undefined) {
        const made = await pgliteRuntime();
        runtime = made.runtime;
        cleanup = made.lease.release;
      } else {
        const harness = await testing(openBun({ url: variant.url }), { schema: appSchema });
        cleanup = () => harness.close();
        runtime = createStoreRuntime({
          drivers: { sql: postgresDriver, ...memoryOthers },
          sql: { db: { name: "db", primary: { url: variant.url } } },
          modelAdapter: "bun",
        });
      }
      runtime.register(db);
      await runtime.startModels();
    }, 60_000);

    afterAll(async () => {
      await runtime.close();
      await cleanup();
    });

    function options(tenant: string, extra: Partial<CreateFxOptions> = {}): CreateFxOptions {
      return {
        flow: "tasks.live",
        effects: ALL,
        storeRuntime: runtime,
        tenantEnabled: true,
        tenant: { id: tenant },
        auth: { userId: `user-${tenant}`, scopes: new Set() },
        ...extra,
      };
    }
    const fxFor = (tenant: string, extra?: Partial<CreateFxOptions>): Fx =>
      createFx(options(tenant, extra));

    const openTasks = (fx: Fx, afterId?: string) =>
      fx.live(fx.store(db).tasks, {
        query: { where: { done: false }, orderBy: { id: "asc" }, limit: 10 },
        ...(afterId !== undefined ? { afterId } : {}),
      });

    test("a frame at start, another after a matching write", async () => {
      const writer = fxFor("start").store(db).tasks;
      await writer.insert({ title: "one" });
      const live = reader(openTasks(fxFor("start")));
      const first = await live.next();
      expect(titles(first)).toEqual(["one"]);
      expect(first.id).toMatch(/^[0-9a-f]{64}$/);
      await writer.insert({ title: "two" });
      const second = await live.next();
      expect(titles(second)).toEqual(["one", "two"]);
      expect(second.id).not.toBe(first.id);
      live.close();
    });

    test("no frame for another tenant's write, or one outside the query", async () => {
      const mine = fxFor("scope-a").store(db).tasks;
      await mine.insert({ title: "mine" });
      const live = reader(openTasks(fxFor("scope-a")));
      expect(titles(await live.next())).toEqual(["mine"]);
      await fxFor("scope-b").store(db).tasks.insert({ title: "theirs" });
      expect(await live.silent()).toBe(true);
      await mine.insert({ title: "finished", done: true });
      expect(await live.silent()).toBe(true);
      await mine.insert({ title: "also mine" });
      expect(titles(await live.next())).toEqual(["mine", "also mine"]);
      live.close();
    });

    test("Last-Event-ID of the current snapshot skips the first frame", async () => {
      const writer = fxFor("resume").store(db).tasks;
      await writer.insert({ title: "a" });
      const before = reader(openTasks(fxFor("resume")));
      const held = await before.next();
      before.close();

      const resumed = reader(openTasks(fxFor("resume", { lastEventId: held.id })));
      expect(await resumed.silent()).toBe(true);
      await writer.insert({ title: "b" });
      expect(titles(await resumed.next())).toEqual(["a", "b"]);
      resumed.close();

      // A stale id is a snapshot the client does not hold: it is sent.
      const stale = reader(openTasks(fxFor("resume"), held.id));
      expect(titles(await stale.next())).toEqual(["a", "b"]);
      stale.close();
    });

    test("limits refuse with OKE1119, and a closed read frees its slot", async () => {
      const liveLimits = { maxPerPrincipal: 2, max: 3 };
      const open = async (tenant: string) => {
        const stream = openTasks(fxFor(tenant, { liveLimits }));
        await stream.ready?.();
        return reader(stream);
      };
      const a1 = await open("lim-a");
      const a2 = await open("lim-a");
      await expect(open("lim-a")).rejects.toMatchObject({ code: 1119 });
      const b1 = await open("lim-b");
      await expect(open("lim-c")).rejects.toMatchObject({ code: 1119 });
      expect(openLiveReads(liveLimits)).toBe(3);
      a1.close();
      const c1 = await open("lim-c");
      for (const live of [a2, b1, c1]) live.close();
      expect(openLiveReads(liveLimits)).toBe(0);
    });

    test("a client disconnect stops the OKModel watch", async () => {
      const writer = fxFor("abort").store(db).tasks;
      const fx = fxFor("abort");
      const real = fx.store(db).tasks;
      let subscription: { readonly state: string } | undefined;
      const spied = {
        find: real.find,
        watch: (...args: unknown[]) => {
          const sub = (real.watch as (...a: unknown[]) => { readonly state: string })(...args);
          subscription = sub;
          return sub;
        },
      };
      const liveLimits = {};
      const client = new AbortController();
      const stream = await withAbortSignal(client.signal, () =>
        createFx(options("abort", { liveLimits })).live(spied, { query: { limit: 5 } } as never),
      );
      const live = reader(stream);
      expect((await live.next()).rows).toEqual([]);
      expect(subscription?.state).not.toBe("stopped");
      client.abort();
      expect(await live.done()).toBe(true);
      expect(subscription?.state).toBe("stopped");
      expect(openLiveReads(liveLimits)).toBe(0);
      await writer.insert({ title: "after" });
    });

    test("app stop ends open reads", async () => {
      const liveLimits = {};
      const live = reader(openTasks(fxFor("stop", { liveLimits })));
      await live.next();
      closeLiveReads(liveLimits);
      expect(await live.done()).toBe(true);
    });

    test("records the read, and refuses an undeclared one", async () => {
      const { fx, ledger } = createFxContext(options("ledger"));
      const live = reader(openTasks(fx));
      await live.next();
      expect(ledger.entries.map((e) => `${e.kind}:${e.resource}`)).toEqual(["read:sql:tasks"]);
      live.close();

      const denied = fxFor("ledger", { effects: { reads: [] } });
      await expect(openTasks(denied).ready?.()).rejects.toThrow(/sql:tasks/);
    });

    test("a query without a limit, or a table without watch(), is OKE1118", async () => {
      const s = fxFor("refused").store(db);
      const fx = fxFor("refused");
      for (const query of [{ where: { done: false } }, { limit: 0 }, { all: "x" }]) {
        expect(() => fx.live(s.tasks, { query } as never)).toThrow(/OKE1118/);
      }
      expect(() => fx.live(s.quiet as never, { query: { limit: 1 } } as never)).toThrow(/OKE1118/);
      expect(() => fx.live(s.tasks as never)).toThrow(/OKE1118/);
    });
  });
}

describe("GET route returning a live read", () => {
  let made: Awaited<ReturnType<typeof pgliteRuntime>>;

  beforeAll(async () => {
    made = await pgliteRuntime();
  }, 60_000);

  afterAll(() => {
    made.lease.release();
  });

  test("streams snapshots with ids, resumes, and answers 429 over the limit", async () => {
    const list = flow("tasks.live", {
      effects: { reads: ["sql:notices"] },
      do: (_input: unknown, fx: Fx) =>
        fx.live(fx.store(db).notices, { query: { orderBy: { id: "asc" }, limit: 5 } }),
    });
    const app = oke({
      name: "live-read-http",
      env: "test",
      startScheduler: false,
      config: { live: { max: 1 } },
      stores: [db],
      bindings: [{ trigger: http.get("/tasks/live").gate("public"), flow: list as AnyFlowDef }],
      registry: "ignore",
      elements: { store: made.runtime },
    });
    const get = (headers: Record<string, string> = {}) =>
      app.fetch(new Request("http://localhost/tasks/live", { headers }));

    const first = await get();
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    const body = first.body!.getReader();
    const text = new TextDecoder().decode((await body.read()).value);
    const id = /^id: ([0-9a-f]{64})\ndata: \{"rows":\[/.exec(text)?.[1];
    expect(id).toBeDefined();

    const over = await get();
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({
      data: null,
      error: { code: "RateLimited", data: { oke: 1119, scope: "instance", max: 1 } },
    });

    await body.cancel();
    const resumed = await get({ "last-event-id": id! });
    expect(resumed.status).toBe(200);
    const next = resumed.body!.getReader();
    const quietFrame = await Promise.race([next.read(), Bun.sleep(400).then(() => "quiet")]);
    expect(quietFrame).toBe("quiet");
    await next.cancel();
    await app.stop();
  }, 60_000);
});
