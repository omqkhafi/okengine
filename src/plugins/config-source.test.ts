/**
 * `configSource` — code floor, DB overrides, automatic KV read-through,
 * and the sync flow's declared effects. Also the plugin-side wiring:
 * hooks follow the box, DB-backed sources contribute their config table.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";

import { memoryKvDriver } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import { store } from "../elements/store/declare.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { createFxContext, type Fx } from "../kernel/fx.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { createPluginRegistry } from "../kernel/registry.ts";
import { http } from "../kernel/triggers.ts";
import { leaseSharedModelDb, type SharedModelLease } from "../test/shared-model-db.ts";
import { configSource, resolvePluginOptions } from "./config-source.ts";
import { maintenanceMode } from "./maintenance-mode.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
});

/** A KV-only source against the in-memory stub. */
function kvFx(kvRef: string, seed: Record<string, unknown>): Fx {
  return createFxContext({
    flow: "x.config-sync",
    effects: { reads: [kvRef as `kv:${string}`], writes: [kvRef as `kv:${string}`] },
    storeData: { [kvRef]: seed },
  }).fx;
}

describe("configSource — box semantics", () => {
  test("current() is the code config before any sync", () => {
    const source = configSource({ plugin: "maintenance-mode", code: { enabled: false } });
    expect(source.current()).toEqual({ enabled: false });
    expect(resolvePluginOptions(source)).toEqual({ enabled: false });
  });

  test("sync reads the KV cache and merges it over code", async () => {
    const cfg = store.kv("cfg");
    const source = configSource({
      plugin: "maintenance-mode",
      code: { enabled: false, retryAfter: 60 },
      kv: cfg,
    });

    const fx = kvFx("kv:cfg", { "oke:plugin-config:maintenance-mode": { enabled: true } });
    const outcome = await source.sync().do(undefined, fx);

    expect(outcome).toEqual({ source: "kv" });
    expect(source.current()).toEqual({ enabled: true, retryAfter: 60 });
  });

  test("a store without an OKModel schema is refused when the source is made", () => {
    expect(() =>
      configSource({ plugin: "headers", code: {}, db: { store: store.sql("plain") } }),
    ).toThrow(/needs an OKModel schema that declares "headers_config"/);
  });
});

const headers = table("headers_config", { key: t.text().primaryKey(), value: t.text() });
const configSchema = schema({ tables: [headers] });
const cfgdb = store.sql("cfgdb", { schema: configSchema });
const cfg = store.kv("cfg");

describe("configSource — DB side on an OKModel store", () => {
  let lease: SharedModelLease;
  let runtime: StoreRuntime;

  beforeAll(async () => {
    lease = await leaseSharedModelDb([configSchema]);
    runtime = createStoreRuntime({
      drivers: { sql: pgliteDriver, kv: memoryKvDriver },
      sqlUrl: "memory://",
      sql: { cfgdb: { name: "cfgdb", primary: { url: "memory://config-source" } } },
      kv: { cfg: {} },
      modelConnect: async () => lease.connect,
    });
    runtime.register(cfgdb);
    runtime.register(cfg);
    await runtime.startModels();
  }, 60_000);

  afterAll(async () => {
    await runtime.close();
    lease.release();
  });

  const fx = (): Fx =>
    createFxContext({
      flow: "headers.config-sync",
      effects: { reads: ["sql:cfgdb", "kv:cfg"], writes: ["sql:cfgdb", "kv:cfg"] },
      storeRuntime: runtime,
    }).fx;

  /** Replace the single config row and drop the KV cache. */
  async function row(value: string | null): Promise<void> {
    const rows = fx().store(cfgdb).headers_config;
    await rows.delete({ where: { key: "config" } });
    if (value !== null) await rows.insert({ key: "config", value });
    await (fx().store(cfg) as { delete(key: string): Promise<boolean> }).delete(
      "oke:plugin-config:headers",
    );
  }

  const source = () =>
    configSource({ plugin: "headers", code: { hsts: false }, db: { store: cfgdb }, kv: cfg });

  test("DB is the source of truth; KV write-back makes the next tick KV-served", async () => {
    await row(JSON.stringify({ hsts: true }));
    const config = source();

    expect(await config.sync().do(undefined, fx())).toEqual({ source: "db" });
    expect(config.current()).toEqual({ hsts: true });

    // Remove the DB row — a fresh invocation must still be served from KV.
    await fx()
      .store(cfgdb)
      .headers_config.delete({ where: { key: "config" } });
    expect(await config.sync().do(undefined, fx())).toEqual({ source: "kv" });
    expect(config.current()).toEqual({ hsts: true });
  });

  test("an empty DB reverts to the code config", async () => {
    await row(null);
    const config = source();
    expect(await config.sync().do(undefined, fx())).toEqual({ source: "code" });
    expect(config.current()).toEqual({ hsts: false });
  });

  test("a corrupt JSON row fails the sync loudly", async () => {
    await row("{not json");
    await expect(source().sync().do(undefined, fx())).rejects.toThrow(/not valid JSON/);
  });
});

describe("configSource — plugin wiring", () => {
  test("the maintenanceMode hook follows the box after a sync", async () => {
    const cfg = store.kv("cfg");
    const source = configSource({
      plugin: "maintenance-mode",
      code: { enabled: false },
      kv: cfg,
    });

    on(http.get("/x"), flow("x.get", { do: () => ({ ok: true }) }));
    const app = oke({ autoBoot: false, name: "cfg-live" }).plug(maintenanceMode(source));

    expect((await app.fetch(new Request("http://localhost/x"))).status).toBe(200);

    await source.sync().do(undefined, kvFx("kv:cfg", {}));
    expect((await app.fetch(new Request("http://localhost/x"))).status).toBe(200);

    const seeded = kvFx("kv:cfg", { "oke:plugin-config:maintenance-mode": { enabled: true } });
    await source.sync().do(undefined, seeded);
    expect((await app.fetch(new Request("http://localhost/x"))).status).toBe(503);
  });

  test("the identity snapshot is the code config, not the live box", async () => {
    const cfg = store.kv("cfg");
    const source = configSource({
      plugin: "maintenance-mode",
      code: { enabled: false },
      kv: cfg,
    });
    await source
      .sync()
      .do(undefined, kvFx("kv:cfg", { "oke:plugin-config:maintenance-mode": { enabled: true } }));

    const registry = createPluginRegistry();
    registry.plug(maintenanceMode(source), { kind: "app" });
    // Double-plug with the same source is a no-op (snapshot still equals code).
    expect(registry.plug(maintenanceMode(source), { kind: "app" })).toBeUndefined();
  });
});
