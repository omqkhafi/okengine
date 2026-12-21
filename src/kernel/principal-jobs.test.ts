/**
 * Principal for background jobs, the gaps #82 left:
 *
 * - a durable run resumed after a crash is the same job (origin, tenant, request id),
 *   with the scopes of the grants as they are now;
 * - a CDC flow runs as `system:<flow>` with the grants of its registration, and
 *   the tenant of the change record;
 * - a job with no tenant may use a store's global tables and is refused (OKE1840)
 *   only on a tenant table.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open } from "okmodel/pg/pglite";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { extractFromSources } from "../compiler/extract.ts";
import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import {
  createPostgresJournalFake,
  createPostgresJournalStore,
} from "../drivers/journal-postgres.ts";
import type { SignalOrigin } from "../drivers/signal-types.ts";
import { resetClocks } from "../elements/clock/declare.ts";
import { resetSignals, signal } from "../elements/signal/declare.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { okeTables } from "../tables/index.ts";
import { oke } from "./app.ts";
import { OkeError } from "./errors.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { createFx } from "./fx.ts";
import { clearJournalHeartbeats } from "./journal.ts";
import { on, resetBindings } from "./on.ts";
import { tenantOfRecord } from "./principal-tenant.ts";
import type { Principal } from "./principal.ts";
import type { AnyFlowDef } from "./flow.ts";
import type { Binding } from "./on.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
  resetSignals();
  resetClocks();
  resetStores();
});

// ── A durable run resumed after a crash is the same job ────────────────────

describe("a durable job resumed after a crash", () => {
  const origin: SignalOrigin = { principal: "u1", tenant: "t1", request: "req-1" };

  /** One `orders.ship` worker that records who it ran as, then parks on a durable sleep. */
  function appFor(name: string, grants: string[], seen: Principal[], flowSeen: string[]) {
    resetBindings();
    resetSignals();
    const placed = signal.once("orders.placed", { grants });
    const ship = flow("orders.ship", {
      durable: true,
      do: async (_input: unknown, fx) => {
        seen.push(fx.identity);
        await fx.step("reserve", () => {
          flowSeen.push("reserve");
          return true;
        });
        await fx.clock.sleep("settle", "200ms");
        await fx.step("dispatch", () => {
          flowSeen.push("dispatch");
          return true;
        });
        return { shipped: true };
      },
    });
    const bindings: Binding[] = [{ trigger: on_signal(placed), flow: ship as AnyFlowDef }];
    return { placed, bindings, name };
  }

  /** `on(signal)` as a trigger value, without registering it globally. */
  function on_signal(decl: { readonly name: string }): Binding["trigger"] {
    return { kind: "signal", name: decl.name };
  }

  async function boot(
    name: string,
    journal: Awaited<ReturnType<typeof createPostgresJournalStore>>,
    instanceId: string,
    parts: ReturnType<typeof appFor>,
  ) {
    const app = oke({
      name,
      env: "test",
      startScheduler: false,
      gate: { unguardedHttp: "allow" },
      bindings: parts.bindings,
      signals: [parts.placed],
      elements: { journal: { store: journal, instanceId, leaseMs: 5_000, driverId: "postgres" } },
    });
    await app.boot({ env: "test", startScheduler: false, signals: [parts.placed] });
    return app;
  }

  test("keeps origin, tenant and request id, and reads the scopes from the grants now", async () => {
    const journal = await createPostgresJournalStore({ sql: createPostgresJournalFake() });
    const first: Principal[] = [];
    const second: Principal[] = [];
    const calls: string[] = [];

    // Instance A takes the work with two grants and parks on the sleep.
    const a = await boot(
      "a",
      journal,
      "A",
      appFor("a", ["orders:ship", "mail:send"], first, calls),
    );
    await a.dispatchSignal("orders.placed", {}, { origin });
    const [stored] = await journal.list();
    expect(stored?.status).toBe("sleeping");
    expect(stored?.tenant).toBe("t1");
    expect(stored?.origin).toEqual({
      surface: "worker",
      via: { kind: "signal", name: "orders.placed" },
      origin,
    });
    clearJournalHeartbeats();
    await a.stop();

    // Instance B runs the next deploy: `mail:send` is gone from the registration.
    const b = await boot("b", journal, "B", appFor("b", ["orders:ship"], second, calls));
    await b.resumeDurable(Date.now() + 1_000);

    expect((await journal.get(stored!.id))?.status).toBe("completed");
    expect(calls).toEqual(["reserve", "dispatch"]); // the finished step was replayed, not re-run
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    const [before, after] = [first[0]!, second[0]!];
    expect(before).toMatchObject({
      id: "system:orders.ship",
      kind: "system",
      surface: "worker",
      tenant: "t1",
      request: "req-1",
      origin: "u1",
      scopes: ["orders:ship", "mail:send"],
    });
    // Same identity; only the scopes follow the grants as they are now.
    expect({ ...after, scopes: [] }).toEqual({ ...before, scopes: [] });
    expect(after.scopes).toEqual(["orders:ship"]);
    await b.stop();
  });

  test("a run with no origin (a schedule) comes back as the same job with its own run id", async () => {
    const journal = await createPostgresJournalStore({ sql: createPostgresJournalFake() });
    const seen: Principal[] = [];
    const calls: string[] = [];
    const parts = appFor("c", ["orders:ship"], seen, calls);
    const a = await boot("c", journal, "A", parts);
    await a.dispatchSignal("orders.placed", {}); // no origin on the message
    const [stored] = await journal.list();
    expect(stored?.origin).toEqual({
      surface: "worker",
      via: { kind: "signal", name: "orders.placed" },
    });
    clearJournalHeartbeats();
    await a.stop();
    const next: Principal[] = [];
    const b = await boot("d", journal, "B", appFor("d", ["orders:ship"], next, calls));
    await b.resumeDurable(Date.now() + 1_000);
    expect(next[0]).toMatchObject({
      id: "system:orders.ship",
      surface: "worker",
      request: stored!.id,
    });
    expect(seen[0]!.request).toBe(stored!.id);
    await b.stop();
  });
});

// ── CDC flows run as system:<flow> ────────────────────────────────────────

describe("a CDC flow", () => {
  const notes = table("notes", { id: t.identity(), body: t.text() });
  const plans = table("plans", { id: t.identity(), name: t.text() }, { tenancy: global("plans") });
  const appSchema = schema({
    tables: [notes, plans],
    tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  });

  test("runs as system:<flow> with the grants of its registration", async () => {
    const db = store.sql("db", { schema: appSchema });
    const seen: Principal[] = [];
    on(
      db.table("notes").changed({ grants: ["notes:index"] }),
      flow("notes.index", { do: (_i: unknown, fx) => void seen.push(fx.identity) }),
    );
    on(
      db.table("notes").changed({ grants: ["notes:audit"] }),
      flow("notes.audit", { do: (_i: unknown, fx) => void seen.push(fx.identity) }),
    );
    on(
      db.table("plans").changed(),
      flow("plans.watch", { do: (_i: unknown, fx) => void seen.push(fx.identity) }),
    );
    // Not booted: a `changed()` flow on a table with no change feed is a boot error, and
    // this test is about who the job runs as, not about the feed.
    const app = oke({
      name: "cdc",
      env: "test",
      startScheduler: false,
      autoBoot: false,
      stores: [db],
    });
    await app.dispatchCdc("notes", { op: "insert", key: { id: 1 } });
    await app.dispatchCdc("plans", { op: "insert", key: { id: 1 } });

    const byId = Object.fromEntries(seen.map((p) => [p.id, p]));
    expect(byId["system:notes.index"]).toMatchObject({
      kind: "system",
      surface: "worker",
      scopes: ["notes:index"],
    });
    expect(byId["system:notes.audit"]?.scopes).toEqual(["notes:audit"]);
    // No grants declared: it holds none.
    expect(byId["system:plans.watch"]?.scopes).toEqual([]);
    expect(Object.keys(byId)).toHaveLength(3);
  });

  test("takes the tenant from the change record's tenant column", () => {
    const db = store.sql("db", { schema: appSchema });
    expect(tenantOfRecord(db, "notes", null, { id: 1, tenantId: "acme" })).toBe("acme");
    // A database row image is snake case.
    expect(tenantOfRecord(db, "notes", { id: 1, tenant_id: "acme" }, null)).toBe("acme");
    // A global table's rows carry no tenant; nor does a record that has no value.
    expect(tenantOfRecord(db, "plans", null, { id: 1, tenantId: "acme" })).toBeNull();
    expect(tenantOfRecord(db, "notes", null, { id: 1 })).toBeNull();
  });

  test("the Manifest lists its grants, on the trigger and on the flow", async () => {
    const manifest = await extractFromSources({
      "src/db.ts": `
        import { store } from "okengine";
        export const db = store.sql("db");
      `,
      "src/jobs.ts": `
        import { on, flow } from "okengine";
        import { db } from "./db.ts";
        on(db.table("notes").changed({ grants: ["notes:index"] }), flow("notes.index", { do: () => {} }));
        on(db.table("plans").changed({ grants: ["plans:audit"] }), flow("plans.audit", { do: () => {} }));
        on(db.table("logs").changed(), flow("logs.watch", { do: () => {} }));
      `,
    });
    expect(manifest.flows?.["notes.index"]?.grants).toEqual(["notes:index"]);
    expect(manifest.flows?.["notes.index"]?.trigger?.cdc?.grants).toEqual(["notes:index"]);
    expect(manifest.flows?.["plans.audit"]?.grants).toEqual(["plans:audit"]);
    expect(manifest.flows?.["plans.audit"]?.trigger?.cdc).toEqual({
      table: "plans",
      grants: ["plans:audit"],
    });
    expect(manifest.flows?.["logs.watch"]?.grants).toBeUndefined();
  });
});

// ── OKE1840 is per table ───────────────────────────────────────────────────

describe("a job with no tenant, in one store", () => {
  const tasks = table("tasks", { id: t.identity(), title: t.text() });
  const projects = table(
    "projects",
    { id: t.identity(), name: t.text() },
    { tenancy: global("shared") },
  );
  const appSchema = schema({
    tables: [...okeTables, tasks, projects],
    tenancy: columnTenancy({ key: "orgId", type: "text" }),
  });
  const db = store.sql("db", { schema: appSchema });

  let harness: { readonly db: object; close(): Promise<void> };
  let runtime: StoreRuntime;

  beforeAll(async () => {
    harness = await testing(await open(), { schema: appSchema });
    const root = new Proxy(harness.db as object, {
      get: (target, key) => (key === "close" ? async () => {} : Reflect.get(target, key)),
    });
    const connect: ModelConnect = () => root;
    runtime = createStoreRuntime({
      drivers: {
        sql: pgliteDriver,
        kv: memoryDrivers.kv,
        files: memoryDrivers.files,
        index: memoryDrivers.index,
      },
      sqlUrl: "memory://",
      modelConnect: async () => connect,
    });
    runtime.register(db);
    await runtime.startModels();
  }, 30_000);

  afterAll(async () => {
    await runtime.close();
    await harness.close();
  });

  const job = (surface: "worker" | "clock", tenant: string | null) =>
    createFx({
      flow: "job",
      surface,
      tenantEnabled: true,
      flowTenantScoped: true,
      tenant: { id: tenant },
      storeRuntime: runtime,
      job: { handler: "job", grants: [] },
    });

  const refusal = (fn: () => unknown): OkeError | undefined => {
    try {
      fn();
    } catch (error) {
      return error as OkeError;
    }
    return undefined;
  };

  for (const surface of ["worker", "clock"] as const) {
    test(`${surface}: the global table works, the tenant table is OKE1840`, async () => {
      const client = job(surface, null).store(db);
      await client.projects.insert({ name: "shared" });
      expect((await client.projects.find({ limit: 5 })).length).toBeGreaterThan(0);
      const refused = refusal(() => client.tasks);
      expect(refused).toBeInstanceOf(OkeError);
      expect(refused?.code).toBe(1840);
      expect(refused?.causeText).toContain(surface);
      expect(refused?.causeText).toContain('"tasks"');
    });
  }

  test("a tenant table is refused inside a transaction too", async () => {
    const client = job("worker", null).store(db);
    let inside: OkeError | undefined;
    await client.tx(async (tx) => {
      await tx.projects.insert({ name: "in tx" });
      inside = refusal(() => (tx as unknown as { tasks: unknown }).tasks);
    });
    expect(inside?.code).toBe(1840);
  });

  test("with a tenant, or when the flow opts out, the tenant table is not refused", async () => {
    const withTenant = job("worker", "acme").store(db);
    await withTenant.tasks.insert({ title: "mine" });
    expect((await withTenant.tasks.find({ limit: 5 })).map((r) => r.title)).toEqual(["mine"]);
    const optOut = createFx({
      flow: "job",
      surface: "worker",
      tenantEnabled: true,
      flowTenantScoped: false,
      tenant: { id: null },
      storeRuntime: runtime,
      job: { handler: "job", grants: [] },
    }).store(db);
    expect(refusal(() => optOut.projects)).toBeUndefined();
  });

  test("a request is not a job: its handle is untouched by this check", () => {
    const http = createFx({
      flow: "route",
      surface: "http",
      tenantEnabled: true,
      flowTenantScoped: true,
      tenant: { id: null },
      storeRuntime: runtime,
    }).store(db);
    expect(refusal(() => (http as unknown as { tasks: unknown }).tasks)).toBeUndefined();
  });

  describe("a table-map store", () => {
    const notes = { kind: "schema-table", tableName: "notes", tenantScoped: undefined };
    const plans = { kind: "schema-table", tableName: "plans", tenantScoped: false };
    const decl = {
      facet: "sql",
      ref: "sql:maps",
      name: "maps",
      schema: { notes, plans },
    } as never;
    const stub = {
      select: () => ({ from: () => Promise.resolve([{ ok: 1 }]) }),
      count: async () => 0,
    };
    const mapJob = (tenant: string | null) =>
      createFx({
        flow: "job",
        surface: "worker",
        tenantEnabled: true,
        flowTenantScoped: true,
        tenant: { id: tenant },
        storeRuntime: { open: async () => stub } as never,
        job: { handler: "job", grants: [] },
      }).store(decl) as unknown as {
        select(): { from(table: unknown): Promise<unknown[]> };
        raw(sql: string): Promise<unknown>;
      };

    test("the unscoped table works, the tenant table is OKE1840, in one store", async () => {
      const handle = mapJob(null);
      expect(await handle.select().from(plans)).toEqual([{ ok: 1 }]);
      const error = await handle
        .select()
        .from(notes)
        .then(
          () => undefined,
          (e: unknown) => e as OkeError,
        );
      expect(error?.code).toBe(1840);
      expect(error?.causeText).toContain('"notes"');
    });

    test("a statement that names no table is refused while the store has a tenant table", async () => {
      const error = await mapJob(null)
        .raw("select 1")
        .then(
          () => undefined,
          (e: unknown) => e as OkeError,
        );
      expect(error?.code).toBe(1840);
    });

    test("with a tenant the same table is not refused", async () => {
      expect(await mapJob("acme").select().from(notes)).toEqual([{ ok: 1 }]);
    });
  });
});
