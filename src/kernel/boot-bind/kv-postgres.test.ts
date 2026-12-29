/**
 * `drivers.store.kv: "postgres"` through boot — every `store.kv` namespace and
 * the rate limit counters live in `oke_kv`, and a database without the engine
 * tables stops the start. The two-process cases need a real PostgreSQL
 * (`OKE_TEST_POSTGRES_URL`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";

import { gate } from "../../elements/gate.ts";
import { store } from "../../elements/store.ts";
import { resetStores } from "../../elements/store/declare.ts";
import {
  appLoginFor,
  applyEngineTables,
  engineTablesDir,
  isolatedPostgres,
  okeTestSchema,
} from "../../tables/test-helpers.ts";
import { oke } from "../app.ts";
import { OkeError } from "../errors.ts";
import { flow, resetFlowSeq } from "../flow.ts";
import { on, resetBindings } from "../on.ts";
import { http } from "../triggers.ts";
import { GATE_KV_NAMESPACE, resetGateKvWarnForTests } from "./gate.ts";

const saved = {
  database: process.env.DATABASE_URL,
  pglite: process.env.OKE_PGLITE_URL,
  docker: process.env.OKE_DOCKER,
  kv: process.env.OKE_KV_DRIVER,
};

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  delete process.env.OKE_DOCKER;
  delete process.env.OKE_KV_DRIVER;
  resetBindings();
  resetFlowSeq();
  resetStores();
  resetGateKvWarnForTests();
});

afterEach(() => {
  resetBindings();
  resetFlowSeq();
  resetStores();
  restore("DATABASE_URL", saved.database);
  restore("OKE_PGLITE_URL", saved.pglite);
  restore("OKE_DOCKER", saved.docker);
  restore("OKE_KV_DRIVER", saved.kv);
});

const limit = () => gate.rate({ max: 5, per: "1m", keyBy: "ip" });

const config = (sql: string, kv: string) => ({
  drivers: {
    store: { sql, kv },
    signal: "memory",
    clock: "frozen",
    channel: { email: "console" },
  },
});

async function bootError(app: { boot(o: never): Promise<unknown> }, options: object) {
  return app.boot(options as never).then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("drivers.store.kv postgres — boot without the engine tables", () => {
  const cases = [
    ["a rate gate and no store", "pglite", () => ({ gate: { policies: [limit()] } })],
    ["a store.kv and no OKModel store", "pglite", () => ({ stores: [store.kv("sessions")] })],
    ["sql memory, never a memory fallback", "memory", () => ({ stores: [store.kv("sessions")] })],
  ] as const;

  for (const [name, sql, declare] of cases) {
    test(`OKE1115: ${name}`, async () => {
      const app = oke({ name: "t", ...declare() });
      const error = await bootError(app, {
        env: "test",
        startScheduler: false,
        config: config(sql, "postgres"),
      });
      expect(error).toBeInstanceOf(OkeError);
      expect((error as OkeError).code).toBe(1115);
      expect((error as OkeError).message).toContain('drivers.store.kv "postgres"');
    });
  }

  test("a policy-only app needs no tables", async () => {
    const app = oke({ name: "t", gate: { policies: [gate.public] } });
    await app.boot({ env: "test", startScheduler: false, config: config("pglite", "postgres") });
    await app.stop();
  });
});

describe("drivers.store.kv postgres — store.kv without durable", () => {
  test("get, set, delete, list and ttl live in oke_kv", async () => {
    const tables = await engineTablesDir();
    process.env.OKE_PGLITE_URL = tables.dir;
    // `OKE_KV_DRIVER` selects it too, over a config that says memory.
    process.env.OKE_DOCKER = "1";
    process.env.OKE_KV_DRIVER = "postgres";
    const main = store.sql("main", { schema: okeTestSchema() });
    const sessions = store.kv("sessions");
    const app = oke({ name: "kv-pg", stores: [main, sessions] });
    try {
      await app.boot({ env: "test", startScheduler: false, config: config("pglite", "memory") });
      const runtime = app.bootResult!.store!;
      expect(runtime.kvDriverId).toBe("postgres");
      const kv = await runtime.kvNamespace("kv:sessions");
      await kv.set("a:1", { n: 1 });
      await kv.set("a:2", "two", "1h");
      expect(await kv.get("a:1")).toEqual({ n: 1 });
      expect(await kv.list("a:")).toEqual(["a:1", "a:2"]);
      expect(await kv.ttlMs("a:1")).toBeNull();
      expect(await kv.ttlMs("a:2")).toBeGreaterThan(3_500_000);
      expect(await kv.delete("a:1")).toBe(true);
      expect(await kv.get("a:1")).toBeUndefined();
      await expect(kv.eval("return 1", [])).rejects.toThrow("does not support eval");
      const row = await (
        runtime.model("main") as unknown as {
          unscoped(reason: string): {
            table(name: string): { one(q: object): Promise<unknown> };
          };
        }
      )
        .unscoped("test")
        .table("oke_kv")
        .one({ where: { namespace: "sessions", key: "a:2" } });
      expect(row).not.toBeNull();
    } finally {
      await app.stop();
      tables.remove();
    }
  });
});

const database = await isolatedPostgres();

describe.skipIf(database === undefined)("drivers.store.kv — two apps on one PostgreSQL", () => {
  /** Boot two apps and send them `each` requests from one caller. Returns how many passed. */
  async function passed(kv: "postgres" | "memory", each: number): Promise<number> {
    const rate = limit();
    const main = store.sql("main", { schema: okeTestSchema() });
    // `oke()` takes the bindings registered so far, so each app registers its own.
    const apps = [0, 1].map(() => {
      resetBindings();
      resetFlowSeq();
      on(
        http.get("/limited", { out: z.object({ ok: z.boolean() }) }).gate(rate),
        flow("limited", { effects: {}, do: () => ({ ok: true }) }),
      );
      return oke({ name: "shared", stores: [main], gate: { policies: [rate] }, env: "dev" });
    });
    try {
      for (const app of apps) {
        await app.boot({
          env: "dev",
          docker: false,
          startScheduler: false,
          config: { db: { driver: "bun" }, ...config("postgres", kv) },
        });
        expect(app.bootResult!.gate!.kvDriverId).toBe(kv);
      }
      let ok = 0;
      for (let i = 0; i < each; i++) {
        for (const app of apps) {
          const res = await app.fetch(new Request("http://localhost/limited"));
          if (res.status === 200) ok++;
          else expect(res.status).toBe(429);
        }
      }
      return ok;
    } finally {
      for (const app of apps) await app.stop();
    }
  }

  async function onDatabase<T>(work: () => Promise<T>): Promise<T> {
    const tables = await applyEngineTables(database!.url);
    const login = await appLoginFor(database!.url);
    process.env.DATABASE_URL = login.url;
    try {
      return await work();
    } finally {
      await login.drop();
      await tables.close();
    }
  }

  test("postgres: the limit is shared", async () => {
    await onDatabase(async () => {
      expect(await passed("postgres", 5)).toBe(5);
      const sql = new Bun.SQL(database!.url, { max: 1 });
      try {
        const rows = await sql`select namespace from oke.oke_kv`;
        expect(rows.map((r: { namespace: string }) => r.namespace)).toEqual([GATE_KV_NAMESPACE]);
      } finally {
        await sql.close();
      }
    });
  });

  test("memory: each process counts its own", async () => {
    await onDatabase(async () => {
      expect(await passed("memory", 6)).toBe(10);
    });
  });
});
