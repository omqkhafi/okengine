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
import { postgresDriver } from "../../drivers/postgres.ts";
import type { DbDriverId } from "../../config/index.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  okeTestSchema,
  openOkeTestModel,
  type OkeTestModel,
} from "../../tables/test-helpers.ts";
import { store } from "./declare.ts";
import { EngineStateSelectionError } from "./engine-model.ts";
import type { ModelConnect } from "./okmodel.ts";
import { createStoreRuntime, type KvStoreFxHandle } from "./runtime.ts";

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
function lend(harness: OkeTestModel, connected?: Promise<void>, closed?: { n: number }) {
  return new Proxy(harness.db as object, {
    get(target, key) {
      if (key === "close") {
        return async () => {
          if (closed) closed.n += 1;
        };
      }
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
    /** Counts the closes of those clients. */
    closed?: { n: number };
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
    return lend(harness, hooks.connected, hooks.closed);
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
        const handle = (await runtime.open(ledger)) as KvStoreFxHandle;
        expect(handle.driverId).toBe("pglite");
        await handle.set("idemp", { orderId: "o1" });
        expect(await handle.get("idemp")).toEqual({ orderId: "o1" });
        const row = await harness.db.oke_kv.one({ where: { namespace: "ledger", key: "idemp" } });
        expect(row?.value).toEqual({ orderId: "o1" });
        await handle.delete("idemp");
        expect(await harness.db.oke_kv.count()).toBe(0);
        await runtime.close();
      } finally {
        await harness.close();
      }
    });

    test("concurrent first opens of a durable namespace share one, and close during them leaks no client", async () => {
      const harness = await variant.open();
      const opened = { n: 0 };
      const closed = { n: 0 };
      try {
        const main = store.sql("main", { schema: okeTestSchema() });
        const ledger = store.kv("ledger", { durable: true });
        const runtime = runtimeFor(harness, [main, ledger], { opened, closed });
        const spaces = await Promise.all([1, 2, 3].map(() => runtime.kvNamespace("kv:ledger")));
        expect(new Set(spaces).size).toBe(1);
        expect(opened.n).toBe(1);
        await runtime.close();
        expect(closed.n).toBeGreaterThan(0);

        // The first open of another runtime is still loading its modules when it closes.
        const early = runtimeFor(harness, [main, ledger]);
        const opening = early.kvNamespace("kv:ledger").catch(() => undefined);
        await early.close();
        await opening;
        expect(early.model("main") === undefined).toBe(true);
      } finally {
        await harness.close();
      }
    });

    test("without an engine store a durable namespace stops with OKE1115", async () => {
      const harness = await variant.open();
      try {
        const ledger = store.kv("ledger", { durable: true });
        const runtime = runtimeFor(harness, [ledger]);
        const error = await runtime.open(ledger).catch((caught: unknown) => caught);
        expect((error as { code?: unknown }).code).toBe(1115);
        await runtime.close();
      } finally {
        await harness.close();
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

describe.skipIf(!OKE_TEST_POSTGRES_URL)("the Console's client", () => {
  const url = OKE_TEST_POSTGRES_URL!;

  test("concurrent first calls open one client, and a failed one retries", async () => {
    const seen = { opened: 0, closed: 0 };
    let fail = true;
    const runtime = createStoreRuntime({
      drivers: { sql: postgresDriver },
      sqlUrl: url,
      modelConnect: async () => () => {
        seen.opened += 1;
        const connected = fail ? Promise.reject(new Error("not reachable")) : Promise.resolve();
        return { connected, close: async () => void (seen.closed += 1) };
      },
    });
    runtime.register(store.sql("user", { schema: appOnly }));
    await expect(runtime.consoleClient("user", url, "viewer")).rejects.toThrow("not reachable");
    expect(seen.opened).toBe(1);
    fail = false;
    seen.closed = 0;
    const [a, b, c] = await Promise.all([
      runtime.consoleClient("user", url, "viewer"),
      runtime.consoleClient("user", url, "viewer"),
      runtime.consoleClient("user", url, "viewer"),
    ]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(seen.opened).toBe(2);
    // Closed while the editor's client is still probing its login.
    const editor = runtime.consoleClient("user", url, "editor");
    await runtime.close();
    await editor;
    expect(seen.opened).toBe(3);
    expect(seen.closed).toBeGreaterThanOrEqual(2);
  });
});
