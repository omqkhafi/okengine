/**
 * `fx.store(db)` on an OKModel schema: the client itself, scoped to the caller's
 * tenant, guarded by the flow's capability token, derived once per run.
 *
 * Real OKModel on PGlite. The runtime reaches the harness's client through a
 * `modelConnect` that lends it, so the suite sees every `for()` and `use()`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fragment, raw, schema, table, t, trusted } from "okmodel/pg";
import { open } from "okmodel/pg/pglite";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import type { SignalTransaction } from "../drivers/signal-types.ts";
import { store } from "../elements/store/declare.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { okeTables } from "../tables/index.ts";
import { OKE_ERRORS, OkeError } from "./errors.ts";
import { createCapabilityToken } from "./capability.ts";
import { createModelGuard } from "./fx-model-client.ts";
import { createFx, createFxContext, type Fx } from "./fx.ts";
import { runInSignalTransaction } from "./signal-tx.ts";
import { withDryRun } from "./dry-run.ts";
import { createJournal, createMemoryJournalStore, type JournalSession } from "./journal.ts";
import type { Effects } from "../manifest/types.ts";

const tasks = table("tasks", {
  id: t.identity(),
  title: t.text(),
  done: t.boolean().default(false),
});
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

class Probe {
  n = 0;
}

let harness: { readonly db: object; close(): Promise<void> };
let runtime: StoreRuntime;
/** How often the runtime derived a tenant scope from the lent root. */
const derived = { for: 0 };

beforeAll(async () => {
  harness = await testing(await open(), { schema: appSchema });
  const root = new Proxy(harness.db as object, {
    get(target, key) {
      if (key === "close") return async () => {};
      if (key === "for") {
        return (...args: unknown[]) => {
          derived.for += 1;
          return (Reflect.get(target, key) as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return Reflect.get(target, key);
    },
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

const ALL: Effects = {
  reads: ["sql:tasks", "sql:projects"],
  writes: ["sql:tasks", "sql:projects"],
};

function fxFor(
  effects: Effects | undefined,
  options: {
    tenant?: { id: string | null };
    journal?: JournalSession;
    signalRuntime?: unknown;
    flow?: string;
    operator?: { id: string };
  } = {},
): Fx {
  return createFx({
    flow: options.flow ?? "flows.tasks",
    ...(effects !== undefined ? { effects } : {}),
    storeRuntime: runtime,
    tenantEnabled: true,
    tenant: options.tenant ?? { id: "acme" },
    ...(options.operator !== undefined ? { operator: options.operator } : {}),
    ...(options.journal !== undefined ? { journal: options.journal } : {}),
    ...(options.signalRuntime !== undefined
      ? { signalRuntime: options.signalRuntime as never }
      : {}),
  });
}

/** The OkeError a call rejects with, or `undefined`. */
async function refusal(run: () => PromiseLike<unknown>): Promise<OkeError | undefined> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error as OkeError;
    throw error;
  }
  return undefined;
}

describe("fx.store(db) on an OKModel schema", () => {
  test("is the OKModel client: find, insert, count, page, aggregate", async () => {
    const fx = fxFor(ALL, { tenant: { id: "t-client" } });
    const { tasks: tt } = fx.store(db);
    await tt.insert({ title: "one" });
    await tt.insert({ title: "two", done: true });
    const rows = await tt.find({ where: { done: false }, limit: 10 });
    expect(rows.map((r) => r.title)).toEqual(["one"]);
    expect(await tt.count({})).toBe(2);
    const page = await tt.page({ limit: 1, orderBy: { id: "asc" } });
    expect(page.items).toHaveLength(1);
    const grouped = await tt.aggregate({ select: { n: { count: true } } });
    expect(grouped).toBeDefined();
  });

  test("enters the tenant scope from the caller's identity: no .for() in user code", async () => {
    const a = fxFor(ALL, { tenant: { id: "t-a" } }).store(db);
    const b = fxFor(ALL, { tenant: { id: "t-b" } }).store(db);
    await a.tasks.insert({ title: "only a" });
    expect((await b.tasks.find({ limit: 10 })).map((r) => r.title)).not.toContain("only a");
    expect((await a.tasks.find({ limit: 10 })).map((r) => r.title)).toContain("only a");
    // The only way out of the scope is `unscoped(reason)`, and a user Principal is refused it.
    const bare = a as unknown as Record<string, unknown>;
    expect(bare["for"]).toBeUndefined();
    expect(typeof bare["unscoped"]).toBe("function");
    expect(Object.keys(bare)).not.toContain("unscoped");
  });

  test("a tenant-less run stays on the root: global tables work, tenant tables are OKModel's own refusal", async () => {
    const fx = fxFor(ALL, { tenant: { id: null } });
    const client = fx.store(db);
    await client.projects.insert({ name: "shared" });
    expect((await client.projects.find({ limit: 5 })).length).toBeGreaterThan(0);
    // The root client only carries the global tables: tenant tables are not on it.
    expect((client as unknown as Record<string, unknown>)["tasks"]).toBeUndefined();
  });

  test("derives the scoped, guarded client once per run, nested tx included", async () => {
    const fx = fxFor(ALL, { tenant: { id: "t-once" } });
    const before = { ...derived };
    const first = fx.store(db);
    for (let i = 0; i < 9; i++) expect(fx.store(db)).toBe(first);
    await first.tx(async (tx) => {
      expect(fx.store(db)).toBe(first);
      await tx.tasks.insert({ title: "in tx" });
      await tx.tx(async (inner) => {
        await inner.tasks.insert({ title: "in savepoint" });
      });
    });
    expect(derived.for - before.for).toBe(1);
  });

  test("a changed tenant derives again, and a handle taken before it is refused", async () => {
    const who = { id: "t-one" as string | null };
    const fx = fxFor(ALL, { tenant: who });
    const old = fx.store(db);
    await old.tasks.insert({ title: "mine" });
    who.id = "t-two";
    const now = fx.store(db);
    expect(now).not.toBe(old);
    const refused = await refusal(() => old.tasks.find({ limit: 1 }));
    expect(refused?.code).toBe(OKE_ERRORS.STORE_CLIENT_REFUSED.code);
    expect(refused?.message).toContain("scoped to a tenant other than the caller's");
    expect((await now.tasks.find({ limit: 10 })).map((r) => r.title)).not.toContain("mine");
  });
});

describe("the guard", () => {
  test("a read needs read on the table, a write needs write", async () => {
    const fx = fxFor({ reads: ["sql:tasks"], writes: [] });
    const { tasks: tt } = fx.store(db);
    await tt.find({ limit: 1 });
    const write = await refusal(() => tt.insert({ title: "x" }));
    expect(write?.code).toBe(OKE_ERRORS.UNDECLARED_WRITE.code);
    expect(write?.message).toContain('Flow "flows.tasks" writes "sql:tasks" without declaring it');
    expect(write?.message).toContain("effects.writes");
  });

  test("an undeclared table is refused with the capability error, not OKM1121", async () => {
    const fx = fxFor({ reads: ["sql:tasks"] });
    const { projects: pp } = fx.store(db);
    const read = await refusal(() => pp.find({ limit: 1 }));
    expect(read?.code).toBe(OKE_ERRORS.UNDECLARED_READ.code);
    expect(read?.message).toContain("sql:projects");
    expect(read?.message).not.toContain("OKM1121");
  });

  test("the store-level ref allows every table of the store", async () => {
    const fx = fxFor({ reads: ["sql:db"], writes: ["sql:db"] });
    const client = fx.store(db);
    await client.tasks.insert({ title: "broad" });
    expect((await client.projects.find({ limit: 1 })).length).toBeGreaterThanOrEqual(0);
  });

  test("a flow with no effects stamped is an open token; an empty declaration denies", async () => {
    await fxFor(undefined).store(db).tasks.find({ limit: 1 });
    const none = await refusal(() => fxFor({}).store(db).tasks.find({ limit: 1 }));
    expect(none?.code).toBe(OKE_ERRORS.UNDECLARED_READ.code);
  });

  test("destructured handles stay guarded and scoped", async () => {
    const fx = fxFor({ reads: ["sql:tasks"], writes: ["sql:tasks"] }, { tenant: { id: "t-d" } });
    const { tasks: tt, projects: pp } = fx.store(db);
    await tt.insert({ title: "d" });
    expect((await tt.find({ limit: 5 })).length).toBe(1);
    expect((await refusal(() => pp.find({ limit: 1 })))?.code).toBe(
      OKE_ERRORS.UNDECLARED_READ.code,
    );
    const other = fxFor(ALL, { tenant: { id: "t-d2" } }).store(db);
    expect(await other.tasks.count({})).toBe(0);
  });

  test("engine tables are refused to an app flow, even when declared", async () => {
    const fx = fxFor({
      reads: ["sql:oke_kv", "sql:db"],
      writes: ["sql:oke_kv", "sql:db"],
    });
    const client = fx.store(db) as unknown as Record<
      string,
      { find(o: object): PromiseLike<unknown> }
    >;
    const refused = await refusal(() => client["oke_kv"]!.find({ limit: 1 }));
    expect(refused?.code).toBe(OKE_ERRORS.STORE_CLIENT_REFUSED.code);
    expect(refused?.message).toContain("engine table");
    expect(refused?.message).toContain("sql:oke_kv");
  });

  test("raw is refused unless the flow declares a raw effect on that store", async () => {
    const run = (effects: Effects) => {
      const client = fxFor(effects, { operator: { id: "op-1" } }).store(db);
      const handle = trusted(client.projects, "test: shared table, no tenant");
      return raw(handle, Probe, "read", fragment`select 1 as n`);
    };
    const refused = await refusal(() => run({ reads: ["sql:db"], writes: ["sql:db"] }));
    expect(refused?.code).toBe(OKE_ERRORS.UNDECLARED_WRITE.code);
    expect(refused?.message).toContain("sql:db:raw");
    const rows = await run({ writes: ["sql:db:raw"] });
    expect((rows as Probe[])[0]?.n).toBe(1);
    // `trusted()` reaches the guard on class raw too: a user-facing caller is refused.
    const client = fxFor({ writes: ["sql:db:raw"] }).store(db);
    const handle = trusted(client.projects, "test: shared table, no tenant");
    const user = await refusal(() => raw(handle, Probe, "read", fragment`select 1 as n`));
    expect(user?.code).toBe(1852);
  });

  test("tx handles, nested savepoints and table() stay guarded", async () => {
    const fx = fxFor({ reads: ["sql:tasks"], writes: ["sql:tasks"] }, { tenant: { id: "t-tx" } });
    const client = fx.store(db);
    await client.tx(async (tx) => {
      await tx.tasks.insert({ title: "ok" });
      const denied = await refusal(() => tx.projects.find({ limit: 1 }));
      expect(denied?.code).toBe(OKE_ERRORS.UNDECLARED_READ.code);
    });
    const viaTable = await refusal(() =>
      (
        client as never as {
          table(n: string): { find(o: object): PromiseLike<unknown> };
        }
      )
        .table("projects")
        .find({ limit: 1 }),
    );
    expect(viaTable?.code).toBe(OKE_ERRORS.UNDECLARED_READ.code);
  });

  test("use() keeps the guard, and close() does not end the shared pool", async () => {
    const fx = fxFor({ reads: [], writes: [] });
    const client = fx.store(db) as unknown as {
      use(feature: object): {
        tasks: { find(o: object): PromiseLike<unknown> };
      };
    };
    const again = client.use({ "~feature": "noop", use: () => ({}) });
    expect((await refusal(() => again.tasks.find({ limit: 1 })))?.code).toBe(
      OKE_ERRORS.UNDECLARED_READ.code,
    );
    await (fx.store(db) as unknown as { close(): Promise<void> }).close?.();
    await fxFor(ALL).store(db).tasks.find({ limit: 1 });
  });

  test("a write in a dry run is refused, a read is not", async () => {
    const fx = fxFor(ALL);
    const { tasks: tt } = fx.store(db);
    const result = await withDryRun(async () => {
      await tt.find({ limit: 1 });
      return refusal(() => tt.insert({ title: "dry" }));
    });
    expect(result.result?.name).toBe("DryRunWriteIsolationError");
  });

  test("a durable flow's call outside fx.step is refused: a replay would run it twice", async () => {
    let inStep = false;
    const journal = { inStep: () => inStep } as unknown as JournalSession;
    const { tasks: tt } = fxFor(ALL, { journal }).store(db);
    const outside = await refusal(() => tt.find({ limit: 1 }));
    expect(outside?.code).toBe(OKE_ERRORS.STORE_CLIENT_REFUSED.code);
    expect(outside?.message).toContain("fx.step");
    inStep = true;
    await tt.find({ limit: 1 });
  });

  describe("durable flows scope the guard to the call, not the run", () => {
    /** A real journal session: `fx.step` and the guard both read it. */
    async function durable(tenant: string): Promise<{ fx: Fx; session: JournalSession }> {
      const session = await createJournal({
        store: createMemoryJournalStore(),
        now: () => 1_000,
      }).start("flows.durable", {});
      const fx = createFx({
        flow: "flows.durable",
        effects: ALL,
        storeRuntime: runtime,
        tenantEnabled: true,
        tenant: { id: tenant },
        journal: session,
        durable: true,
      });
      return { fx, session };
    }

    test("fx.all: a bare call is refused while a sibling step runs, the step's own call is not", async () => {
      const { fx } = await durable("t-all");
      const { tasks: tt } = fx.store(db);
      let release!: () => void;
      const parked = new Promise<void>((resolve) => (release = resolve));
      let started!: () => void;
      const stepRunning = new Promise<void>((resolve) => (started = resolve));
      const [inStep, bare] = await fx.all([
        () =>
          fx.step("read", async () => {
            started();
            await parked;
            return (await tt.find({ limit: 1 })).length;
          }),
        async () => {
          // The sibling step is mid-flight: a per-run counter would let this through.
          await stepRunning;
          try {
            return await refusal(() => tt.find({ limit: 1 }));
          } finally {
            release();
          }
        },
      ]);
      expect(typeof inStep).toBe("number");
      expect(bare?.code).toBe(OKE_ERRORS.STORE_CLIENT_REFUSED.code);
      expect(bare?.message).toContain("fx.step");
    });

    test("a read outside fx.step is refused too, and so is a call after the step ended", async () => {
      const { fx } = await durable("t-after");
      const { tasks: tt } = fx.store(db);
      await fx.step("write", () => tt.insert({ title: "in-step" }).then(() => 1));
      expect((await refusal(() => tt.find({ limit: 1 })))?.code).toBe(
        OKE_ERRORS.STORE_CLIENT_REFUSED.code,
      );
      expect((await refusal(() => tt.insert({ title: "late" })))?.code).toBe(
        OKE_ERRORS.STORE_CLIENT_REFUSED.code,
      );
    });

    test("a nested step keeps the call inside, and a step in another run does not lend its scope", async () => {
      const a = await durable("t-nest-a");
      const b = await durable("t-nest-b");
      const { tasks: ta } = a.fx.store(db);
      const { tasks: tb } = b.fx.store(db);
      await a.fx.step("outer", async () => {
        await a.fx.step("inner", () => ta.count({}));
        // Run b is not in a step even though run a's step is open in this context.
        expect((await refusal(() => tb.find({ limit: 1 })))?.code).toBe(
          OKE_ERRORS.STORE_CLIENT_REFUSED.code,
        );
        return ta.count({});
      });
    });
  });

  test("allowed calls land in the effect ledger on the ref that allowed them", async () => {
    const context = createFxContext({
      flow: "flows.tasks",
      effects: { reads: ["sql:tasks"], writes: ["sql:db"] },
      storeRuntime: runtime,
      tenantEnabled: true,
      tenant: { id: "acme" },
    });
    const client = context.fx.store(db);
    await client.tasks.find({ limit: 1 });
    await client.projects.insert({ name: "ledger" });
    const entries = context.ledger.entries.map((e) => `${e.kind} ${e.resource}`);
    expect(entries).toEqual(["read sql:tasks", "write sql:db"]);
  });
});

describe("transactions keep today's emit behaviour", () => {
  /** A signal runtime whose outbox records what happened to it. */
  function signals() {
    const log: string[] = [];
    const bus = {
      async begin(): Promise<SignalTransaction> {
        log.push("begin");
        return {
          write: async () => {},
          emit: async () => {},
          commit: async () => void log.push("commit"),
          rollback: async () => void log.push("rollback"),
        };
      },
    };
    return { log, runtime: { bus } };
  }

  test("an outbox opens around tx and commits after the SQL commit", async () => {
    const { log, runtime: signalRuntime } = signals();
    const client = fxFor(ALL, { signalRuntime, tenant: { id: "t-sig" } }).store(db);
    await client.tx(async (tx) => {
      log.push("body");
      await tx.tasks.insert({ title: "staged" });
    });
    expect(log).toEqual(["begin", "body", "commit"]);
  });

  test("a throwing tx rolls the outbox back and rethrows", async () => {
    const { log, runtime: signalRuntime } = signals();
    const client = fxFor(ALL, {
      signalRuntime,
      tenant: { id: "t-sig2" },
    }).store(db);
    await expect(
      client.tx(async (tx) => {
        await tx.tasks.insert({ title: "gone" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(log).toEqual(["begin", "rollback"]);
    expect(await client.tasks.count({ where: { title: "gone" } })).toBe(0);
  });

  test("a tx started inside a signal transaction joins its outbox", async () => {
    const { log, runtime: signalRuntime } = signals();
    const client = fxFor(ALL, {
      signalRuntime,
      tenant: { id: "t-sig3" },
    }).store(db);
    const outer = await signalRuntime.bus.begin();
    await runInSignalTransaction(outer, () =>
      client.tx(async (tx) => {
        await tx.tasks.insert({ title: "joined" });
      }),
    );
    expect(log).toEqual(["begin"]);
  });

  test("tx in a dry run is refused", async () => {
    const client = fxFor(ALL).store(db);
    const result = await withDryRun(async () => refusal(() => client.tx(async () => 1)));
    expect(result.result?.name).toBe("DryRunWriteIsolationError");
  });
});

describe("old-form stores keep SqlStoreHandle", () => {
  test("a store.sql without an OKModel schema is not the client", () => {
    const legacy = store.sql("legacy", {});
    runtime.register(legacy);
    const handle = fxFor(ALL).store(legacy);
    expect(typeof handle.select).toBe("function");
    expect(typeof handle.transaction).toBe("function");
  });
});

describe("unscoped(reason) at run time", () => {
  /** A worker or Clock job: Principal kind `system`, no tenant of its own. */
  function jobContext(surface: "worker" | "clock", tenant: string | null = null) {
    return createFxContext({
      flow: "flows.reindex",
      effects: ALL,
      storeRuntime: runtime,
      tenantEnabled: true,
      tenant: { id: tenant },
      surface,
      job: { handler: "flows.reindex", grants: [] },
    });
  }

  test("a worker reads across tenants with a reason, and the run record carries it", async () => {
    await fxFor(ALL, { tenant: { id: "u-a" } })
      .store(db)
      .tasks.insert({ title: "from a" });
    await fxFor(ALL, { tenant: { id: "u-b" } })
      .store(db)
      .tasks.insert({ title: "from b" });
    const context = jobContext("worker");
    const rows = await context.fx.store(db).unscoped("rebuild search index").tasks.find({
      limit: 100,
    });
    const titles = rows.map((r) => r.title);
    expect(titles).toContain("from a");
    expect(titles).toContain("from b");
    const read = context.ledger.entries.find((e) => e.resource === "sql:tasks");
    expect(read?.unscoped).toBe("rebuild search index");
  });

  test("a Clock job may, and a call made without it carries no reason", async () => {
    const context = jobContext("clock", "u-a");
    await context.fx.store(db).unscoped("nightly report").tasks.count({});
    await context.fx.store(db).tasks.count({});
    expect(context.ledger.entries.map((e) => e.unscoped)).toEqual(["nightly report", undefined]);
  });

  test("a user Principal is refused at the call with OKE1850", async () => {
    const client = fxFor(ALL, { tenant: { id: "u-a" } }).store(db);
    const refused = await refusal(async () => client.unscoped("because"));
    expect(refused?.code).toBe(1850);
    expect(refused?.message).toContain('Flow "flows.tasks"');
  });

  test("a service key is refused too", async () => {
    const fx = createFx({
      flow: "flows.tasks",
      effects: ALL,
      storeRuntime: runtime,
      tenantEnabled: true,
      tenant: { id: "u-a" },
      auth: { userId: "svc", apiKeyId: "key-1", scopes: [] },
    } as never);
    const refused = await refusal(async () => fx.store(db).unscoped("because"));
    expect(refused?.code).toBe(1850);
  });

  test("a missing or empty reason is OKE1851, even for a worker", async () => {
    const client = jobContext("worker").fx.store(db) as unknown as {
      unscoped(reason?: unknown): unknown;
    };
    for (const bad of [undefined, "", "   ", 7]) {
      const refused = await refusal(async () => client.unscoped(bad));
      expect(refused?.code).toBe(1851);
    }
  });

  test("the guard is the second line: a client obtained as a worker is refused once the Principal is a user", async () => {
    // Dynamic code that got an unscoped client and ran it under a user Principal.
    const refused = await refusal(async () => {
      const guard = (await import("./fx-model-client.ts")).createModelGuard({
        flow: "flows.dynamic",
        storeRef: "sql:db",
        capability: createCapabilityToken("flows.dynamic", ALL),
        tenant: () => "u-a",
        principal: () => ({ kind: "user", surface: "http" }),
      });
      guard({
        kind: "read",
        method: "find",
        table: "tasks",
        scope: { unscoped: "sneaky" },
      });
    });
    expect(refused?.code).toBe(1850);
  });
});

describe("trusted(client, reason) at run time", () => {
  const RAW: Effects = {
    ...ALL,
    writes: [...(ALL.writes ?? []), "sql:db:raw"],
  };
  const guardFor = (kind: "user" | "service" | "system" | "operator") =>
    createModelGuard({
      flow: "flows.dynamic",
      storeRef: "sql:db",
      capability: createCapabilityToken("flows.dynamic", RAW),
      tenant: () => "u-a",
      principal: () => ({ kind, surface: "http" }),
    });
  const rawCall = (trusted: unknown) =>
    ({
      kind: "raw",
      method: "raw",
      scope: { trusted },
    }) as unknown as Parameters<ReturnType<typeof createModelGuard>>[0];

  test.each(["user", "service"] as const)(
    "a %s Principal is refused with OKE1852",
    async (kind) => {
      const refused = await refusal(async () => guardFor(kind)(rawCall("sneaky")));
      expect(refused?.code).toBe(1852);
      expect(refused?.message).toContain('Flow "flows.dynamic"');
    },
  );

  test.each(["system", "operator"] as const)("a %s Principal passes", (kind) => {
    expect(() => guardFor(kind)(rawCall("backfill"))).not.toThrow();
  });

  test("a missing or empty reason is OKE1853, even for a worker", async () => {
    for (const bad of ["", "   ", 7]) {
      const refused = await refusal(async () => guardFor("system")(rawCall(bad)));
      expect(refused?.code).toBe(1853);
    }
  });

  test("a real client: typed raw() through trusted() under a user Principal is OKE1852", async () => {
    const client = fxFor({ reads: ["sql:db"], writes: ["sql:db", "sql:db:raw"] }).store(db);
    const typedRaw = raw as unknown as (client: object, sql: string, params: unknown[]) => unknown;
    const refused = await refusal(async () => typedRaw(trusted(client, "sneaky"), "select 1", []));
    expect(refused?.code).toBe(1852);
  });

  test("raw SQL through a client that never went through trusted() is not this guard's refusal", () => {
    const call = { kind: "raw", method: "raw" } as unknown as Parameters<
      ReturnType<typeof createModelGuard>
    >[0];
    expect(() => guardFor("user")(call)).not.toThrow();
  });

  test("the run record carries the reason", () => {
    const ledgerEntries: { trusted?: string }[] = [];
    const guard = createModelGuard({
      flow: "flows.job",
      storeRef: "sql:db",
      capability: createCapabilityToken("flows.job", RAW),
      tenant: () => null,
      principal: () => ({ kind: "system", surface: "worker" }),
      ledger: {
        record: (entry: never) => ledgerEntries.push(entry),
        entries: [],
      } as never,
    });
    guard(rawCall("backfill search column"));
    expect(ledgerEntries[0]?.trusted).toBe("backfill search column");
  });
});
