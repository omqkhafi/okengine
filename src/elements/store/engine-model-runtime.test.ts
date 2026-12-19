/**
 * `StoreRuntime.engineModel()` — the client of the one OKModel store that
 * carries the engine tables, and what happens around it: no such store, two of
 * them, a client that is still connecting, and durable KV riding the client.
 *
 * Each case runs on PGlite and, when `OKE_TEST_POSTGRES_URL` is set, on real
 * PostgreSQL. The engine tables come from the `okmodel/testing` harness; the
 * runtime reaches that database through a `modelConnect` that hands out its
 * client, so the suite controls when `connected` settles.
 */

import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import type { DbDriverId } from "../../config/index.ts";
import {
  engineTablesDir,
  okeModelVariants,
  okeTestSchema,
  openOkeTestModel,
  type OkeTestModel,
} from "../../tables/test-helpers.ts";
import { store } from "./declare.ts";
import { EngineStateSelectionError } from "./engine-model.ts";
import type { ModelConnect } from "./okmodel.ts";
import { createStoreRuntime, type KvStoreFxHandle } from "./runtime.ts";

const ctx = { effects: {} };

const widgets = table(
  "widgets",
  { id: t.text().primaryKey(), label: t.text() },
  { tenancy: global("test") },
);
const appOnly = schema({
  tables: [widgets],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

/** The harness client with a close that leaves the pool to the harness. */
function lend(harness: OkeTestModel, connected?: Promise<void>) {
  return new Proxy(harness.db as object, {
    get(target, key) {
      if (key === "close") return async () => {};
      if (key === "connected" && connected) return connected;
      return Reflect.get(target, key);
    },
  });
}

/** Runtime over `stores`, whose OKModel clients are `lend(harness)`. */
function runtimeFor(
  harness: OkeTestModel,
  stores: ReadonlyArray<ReturnType<typeof store.sql | typeof store.kv>>,
  hooks: {
    connected?: Promise<void>;
    opened?: { n: number };
    /** Collects the options each client was opened with. */
    options?: Array<Record<string, unknown>>;
    /** `db.driver`; the runtime derives it from the SQL driver otherwise. */
    adapter?: DbDriverId;
    /** The runtime's own SQL URL (default: an empty in-memory PGlite). */
    sqlUrl?: string;
  } = {},
) {
  const connect: ModelConnect = (_url, options) => {
    if (hooks.opened) hooks.opened.n += 1;
    hooks.options?.push(options);
    return lend(harness, hooks.connected);
  };
  const runtime = createStoreRuntime({
    drivers: {
      sql: pgliteDriver,
      kv: memoryDrivers.kv,
      files: memoryDrivers.files,
      index: memoryDrivers.index,
    },
    sqlUrl: hooks.sqlUrl ?? "memory://",
    now: () => 1_000_000,
    modelConnect: async () => connect,
    ...(hooks.adapter !== undefined ? { modelAdapter: hooks.adapter } : {}),
  });
  for (const decl of stores) runtime.register(decl);
  return runtime;
}

for (const variant of okeModelVariants()) {
  describe(`engine model — ${variant.name}`, () => {
    test("no OKModel store selects nothing and starts nothing", async () => {
      const harness = await variant.open();
      const opened = { n: 0 };
      try {
        const runtime = runtimeFor(harness, [], { opened });
        await runtime.startModels();
        expect(await runtime.engineModel()).toBeUndefined();
        expect(opened.n).toBe(0);
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("an OKModel store without the engine tables is not selected", async () => {
      const harness = await variant.open();
      try {
        const modern = store.sql("modern", { schema: appOnly });
        const runtime = runtimeFor(harness, [modern]);
        expect(await runtime.engineModel()).toBeUndefined();
        await runtime.startModels();
        expect(runtime.model("modern")).toBeDefined();
        expect(await runtime.engineModel()).toBeUndefined();
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("the store that carries the engine tables is selected among others", async () => {
      const harness = await variant.open();
      try {
        const modern = store.sql("modern", { schema: appOnly });
        const main = store.sql("main", { schema: okeTestSchema() });
        const runtime = runtimeFor(harness, [modern, main]);
        const client = await runtime.engineModel();
        expect(client).toBeDefined();
        expect(client).toBe(runtime.model("main"));
        expect(client).not.toBe(runtime.model("modern"));
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("two stores that carry the engine tables fail the start, naming both, opening nothing", async () => {
      const harness = await variant.open();
      const opened = { n: 0 };
      try {
        const a = store.sql("primary", { schema: okeTestSchema() });
        const b = store.sql("archive", { schema: okeTestSchema({ vault: true }) });
        const runtime = runtimeFor(harness, [a, b], { opened });
        const failure = await runtime.startModels().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(EngineStateSelectionError);
        expect((failure as EngineStateSelectionError).stores).toEqual(["primary", "archive"]);
        expect(opened.n).toBe(0);
        await expect(runtime.engineModel()).rejects.toBeInstanceOf(EngineStateSelectionError);
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("a client that is still connecting holds every caller until it is connected", async () => {
      const harness = await variant.open();
      const opened = { n: 0 };
      let release: () => void = () => {};
      const connected = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        const main = store.sql("main", { schema: okeTestSchema() });
        const runtime = runtimeFor(harness, [main], { connected, opened });
        const settled: string[] = [];
        const early = runtime.engineModel().then((client) => {
          settled.push("early");
          return client;
        });
        const start = runtime.startModels().then(() => settled.push("start"));
        const late = runtime.engineModel().then((client) => {
          settled.push("late");
          return client;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(settled).toEqual([]);
        release();
        const [first, second] = await Promise.all([early, late, start]);
        expect(first).toBeDefined();
        expect(second).toBe(first);
        expect(opened.n).toBe(1);
        await runtime.close();
      } finally {
        release();
        await harness.close();
      }
    });

    test("a durable store.kv namespace is stored through the engine client", async () => {
      const harness = await variant.open();
      try {
        const main = store.sql("main", { schema: okeTestSchema() });
        const ledger = store.kv("ledger", { durable: true });
        const runtime = runtimeFor(harness, [main, ledger]);
        const handle = (await runtime.open(ledger, ctx)) as KvStoreFxHandle;
        expect(handle.driverId).toBe("pglite");
        await handle.set("idemp", { orderId: "o1" });
        expect(await handle.get("idemp")).toEqual({ orderId: "o1" });
        const row = await harness.db.oke_kv.one({ where: { namespace: "ledger", key: "idemp" } });
        expect(row?.value).toBe(JSON.stringify({ orderId: "o1" })); // JSON text, as 0.24 wrote it
        await handle.delete("idemp");
        expect(await harness.db.oke_kv.count()).toBe(0);
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("without an engine store a durable namespace keeps the SQL path", async () => {
      const harness = await variant.open();
      // The SQL path finds `oke_kv` where a migration made it: it runs no DDL of its own.
      const copy = await engineTablesDir();
      try {
        const ledger = store.kv("ledger", { durable: true });
        const runtime = runtimeFor(harness, [ledger], { sqlUrl: copy.dir });
        const handle = (await runtime.open(ledger, ctx)) as KvStoreFxHandle;
        await handle.set("idemp", { orderId: "o1" });
        expect(await harness.db.oke_kv.count()).toBe(0);
        await runtime.close();
      } finally {
        await harness.close();
        copy.remove();
      }
    });
  });
}

describe("engine model — how each client is opened", () => {
  /** The options of the engine store's client and of a user store's, on one adapter. */
  async function opened(adapter: DbDriverId) {
    const harness = await openOkeTestModel();
    const options: Array<Record<string, unknown>> = [];
    try {
      const user = store.sql("user", { schema: appOnly });
      const main = store.sql("main", { schema: okeTestSchema() });
      const runtime = runtimeFor(harness, [user, main], { options, adapter });
      await runtime.startModels();
      await runtime.close();
    } finally {
      await harness.close();
    }
    return {
      engine: options.find((o) => o.schema !== appOnly),
      user: options.find((o) => o.schema === appOnly),
    };
  }

  test("only the store that carries the engine tables opens with named statements", async () => {
    const { engine, user } = await opened("bun");
    expect(engine?.prepared).toBeDefined();
    expect(user).toBeDefined();
    expect(user?.prepared).toBeUndefined();
  });

  // Only Bun.sql's named mode is bounded (512 shapes, proven lookups and one-row writes, pooler
  // fallback). The others name every parameterised statement, so they keep the unnamed default;
  // PGlite refuses the option outright (OKM1120).
  for (const adapter of ["postgresjs", "pg", "neon", "pglite"] as const) {
    test(`${adapter} opens the engine store without named statements`, async () => {
      const { engine } = await opened(adapter);
      expect(engine).toBeDefined();
      expect(engine?.prepared).toBeUndefined();
    });
  }
});
