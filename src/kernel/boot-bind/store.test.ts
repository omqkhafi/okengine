/**
 * Store binder — docker profile (+ env overrides).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, t, table } from "okmodel/pg";
import { startupRedisUrl } from "../../test/reset-element-registries.ts";
import { oke } from "../app.ts";
import { files, store, type KvStoreFxHandle } from "../../elements/store.ts";
import {
  bindStore,
  indexDriverFor,
  resetFilesFsWarnForTests,
  resetKvDurableWarnsForTests,
  resolveFilesDriverId,
  resolveIndexDriverId,
  resolveKvDriverId,
  resolveSqlDriverId,
  sqlBindingForDecl,
} from "./store.ts";

const notesSchema = schema({ tables: [table("notes", { id: t.text().primaryKey() })] });

describe("bindStore driver resolution", () => {
  const prev = {
    docker: process.env.OKE_DOCKER,
    sql: process.env.OKE_SQL_DRIVER,
    kv: process.env.OKE_KV_DRIVER,
    files: process.env.OKE_FILES_DRIVER,
    index: process.env.OKE_INDEX_DRIVER,
  };

  afterEach(() => {
    if (prev.docker === undefined) delete process.env.OKE_DOCKER;
    else process.env.OKE_DOCKER = prev.docker;
    if (prev.sql === undefined) delete process.env.OKE_SQL_DRIVER;
    else process.env.OKE_SQL_DRIVER = prev.sql;
    if (prev.kv === undefined) delete process.env.OKE_KV_DRIVER;
    else process.env.OKE_KV_DRIVER = prev.kv;
    if (prev.files === undefined) delete process.env.OKE_FILES_DRIVER;
    else process.env.OKE_FILES_DRIVER = prev.files;
    if (prev.index === undefined) delete process.env.OKE_INDEX_DRIVER;
    else process.env.OKE_INDEX_DRIVER = prev.index;
  });

  test("test env keeps pglite / memory / fs from config", () => {
    const options = {
      config: {
        drivers: {
          store: {
            sql: { dev: "postgres", test: "pglite", prod: "postgres" },
            kv: { dev: "redis", test: "memory", prod: "redis" },
            files: { dev: "s3", test: "fs", prod: "s3" },
          },
        },
      },
    };
    expect(resolveSqlDriverId(options, "test", false)).toBe("pglite");
    expect(resolveKvDriverId(options, "test", false)).toBe("memory");
    expect(resolveFilesDriverId(options, "test", false)).toBe("fs");
  });

  test("dev env uses compose profile (falls back to prod)", () => {
    const options = {
      config: {
        drivers: {
          store: {
            sql: { dev: "postgres", test: "pglite", prod: "postgres" },
            kv: { dev: "redis", test: "memory", prod: "redis" },
            files: { dev: "s3", test: "fs", prod: "s3" },
          },
        },
      },
    };
    expect(resolveSqlDriverId(options, "dev", true)).toBe("postgres");
    expect(resolveKvDriverId(options, "dev", true)).toBe("redis");
    expect(resolveFilesDriverId(options, "dev", true)).toBe("s3");
  });

  test("docker mode honours OKE_*_DRIVER overrides", () => {
    process.env.OKE_SQL_DRIVER = "postgres";
    process.env.OKE_KV_DRIVER = "redis";
    process.env.OKE_FILES_DRIVER = "s3";
    expect(resolveSqlDriverId({}, "dev", true)).toBe("postgres");
    expect(resolveKvDriverId({}, "dev", true)).toBe("redis");
    expect(resolveFilesDriverId({}, "dev", true)).toBe("s3");
  });

  test("pinning only `test` never leaks into dev/prod — each keeps its real default", () => {
    const options = {
      config: {
        drivers: {
          store: {
            sql: { test: "pglite" },
          },
        },
      },
    };
    expect(resolveSqlDriverId(options, "test", false)).toBe("pglite");
    expect(resolveSqlDriverId(options, "dev", true)).toBe("postgres");
    expect(resolveSqlDriverId(options, "prod", true)).toBe("postgres");
    // kv / files are untouched by the sql-only override.
    expect(resolveKvDriverId(options, "test", false)).toBe("memory");
    expect(resolveKvDriverId(options, "dev", true)).toBe("redis");
  });
});

describe("sqlBindingForDecl", () => {
  test("pool.max lands on the binding; min is ignored", () => {
    const binding = sqlBindingForDecl("db", "postgres://primary/db", {
      driver: "postgres",
      pool: { max: 20, min: 2 },
    });
    expect(binding).toEqual({
      name: "db",
      primary: { url: "postgres://primary/db", pool: { max: 20 } },
    });
  });

  test("a string pin keeps the URL and omits pool", () => {
    expect(sqlBindingForDecl("db", "memory://", "pglite")).toEqual({
      name: "db",
      primary: { url: "memory://" },
    });
  });
});

describe("bindStore durable KV routing", () => {
  const prev = {
    redis: process.env.REDIS_URL,
    kv: process.env.OKE_STORE_KV_URL,
    database: process.env.DATABASE_URL,
    sql: process.env.OKE_STORE_SQL_URL,
    pglite: process.env.OKE_PGLITE_URL,
  };

  afterEach(() => {
    resetKvDurableWarnsForTests();
    const redis = prev.redis ?? startupRedisUrl();
    if (redis === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = redis;
    if (prev.kv === undefined) delete process.env.OKE_STORE_KV_URL;
    else process.env.OKE_STORE_KV_URL = prev.kv;
    if (prev.database === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prev.database;
    if (prev.sql === undefined) delete process.env.OKE_STORE_SQL_URL;
    else process.env.OKE_STORE_SQL_URL = prev.sql;
    if (prev.pglite === undefined) delete process.env.OKE_PGLITE_URL;
    else process.env.OKE_PGLITE_URL = prev.pglite;
  });

  test("pglite + durable in test does not throw or warn", () => {
    const warnings: string[] = [];
    const prevWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      bindStore(
        { stores: [store.kv("ledger", { durable: true })] },
        "test",
        () => Date.now(),
        false,
      );
      expect(warnings.some((w) => w.includes("durable"))).toBe(false);
    } finally {
      console.warn = prevWarn;
    }
  });

  test("postgres + durable without DATABASE_URL throws outside test", () => {
    delete process.env.DATABASE_URL;
    delete process.env.OKE_STORE_SQL_URL;
    process.env.REDIS_URL = "redis://cache";
    expect(() =>
      bindStore(
        {
          stores: [store.kv("ledger", { durable: true })],
          config: {
            drivers: {
              store: {
                sql: { dev: "postgres", test: "pglite", prod: "postgres" },
                kv: { dev: "redis", test: "memory", prod: "redis" },
              },
            },
          },
        },
        "dev",
        () => Date.now(),
        false,
      ),
    ).toThrow(/DATABASE_URL/);
  });

  test("redis + cache-shaped KV warns once outside test", () => {
    process.env.OKE_PGLITE_URL = "memory://";
    process.env.REDIS_URL = "redis://cache";
    const warnings: string[] = [];
    const prevWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const options = {
        stores: [store.kv("sessions")],
        config: {
          drivers: {
            store: {
              sql: "pglite",
              kv: { dev: "redis", test: "memory", prod: "redis" },
            },
          },
        },
      };
      bindStore(options, "dev", () => Date.now(), false);
      bindStore(options, "dev", () => Date.now(), false);
      expect(warnings.filter((w) => w.includes("cache-shaped"))).toHaveLength(1);
    } finally {
      console.warn = prevWarn;
    }
  });

  test("non-durable KV keeps REDIS_URL; durable does not", async () => {
    process.env.REDIS_URL = "redis://cache";
    const sessions = store.kv("sessions");
    const ledger = store.kv("ledger", { durable: true });
    const runtime = bindStore(
      {
        stores: [sessions, ledger, store.sql("db", { schema: notesSchema })],
        config: { drivers: { store: { sql: { test: "pglite" }, kv: { test: "memory" } } } },
      },
      "test",
      () => Date.now(),
      false,
    );
    const cache = await runtime.open(sessions);
    expect(cache.driverId).toBe("memory");
    // Durable KV needs the engine tables on an OKModel store; it never takes REDIS_URL.
    const durable = await runtime.open(ledger).catch((caught: unknown) => caught);
    expect((durable as { code?: unknown }).code).toBe(1115);
    await runtime.close();
  });

  test("durable KV in test with no store.sql is the process-local map", async () => {
    const ledger = store.kv("ledger", { durable: true });
    const runtime = bindStore({ stores: [ledger] }, "test", () => Date.now(), false);
    expect(await runtime.primarySql()).toBeUndefined();
    const handle = (await runtime.open(ledger)) as KvStoreFxHandle;
    expect(handle.driverId).toBe("memory");
    await handle.set("a", { n: 1 });
    expect(await handle.get("a")).toEqual({ n: 1 });
    await runtime.close();
  });

  test('drivers.store.kv "postgres" with no engine tables is OKE1115, also in test', async () => {
    const ledger = store.kv("ledger");
    const runtime = bindStore(
      { stores: [ledger], config: { drivers: { store: { kv: { test: "postgres" } } } } },
      "test",
      () => Date.now(),
      false,
    );
    const failure = await runtime.open(ledger).catch((caught: unknown) => caught);
    expect((failure as { code?: unknown }).code).toBe(1115);
    await runtime.close();
  });
});

describe("bindStore raw SQL driver", () => {
  test("a test app that declares no store.sql has none", async () => {
    const runtime = bindStore({ stores: [store.kv("c")] }, "test", () => Date.now(), false);
    expect(await runtime.primarySql()).toBeUndefined();
    await runtime.close();
  });

  test("a lent client opens no second database beside it", async () => {
    const connect = (() => {
      throw new Error("not opened here");
    }) as never;
    const runtime = bindStore(
      { stores: [store.sql("db", { schema: notesSchema })] },
      "test",
      () => Date.now(),
      false,
      { modelConnect: async () => connect },
    );
    expect(await runtime.primarySql()).toBeUndefined();
    await runtime.close();
  });

  test.each([
    [
      "memory",
      /drivers\.store\.sql "memory" was removed — use "postgres" \(dev, prod\) or "pglite"/,
    ],
    [
      { driver: "postgres", replicas: ["postgres://ro-1/db"] },
      /drivers\.store\.sql\.replicas was removed/,
    ],
  ])("refuses the removed setting %j", (pin, message) => {
    const options = {
      stores: [store.sql("db", { schema: notesSchema })],
      config: { drivers: { store: { sql: { test: pin } } } },
    } as never;
    expect(() => bindStore(options, "test", () => Date.now(), false)).toThrow(message);
  });
});

describe("bindStore pglite datadir", () => {
  const prev = process.env.OKE_PGLITE_URL;

  afterEach(() => {
    if (prev === undefined) delete process.env.OKE_PGLITE_URL;
    else process.env.OKE_PGLITE_URL = prev;
  });

  test.each(["", "file://"])(
    'boot starts on a "%s" datadir whose parent folders do not exist',
    async (prefix) => {
      const root = await mkdtemp(join(tmpdir(), "oke-pglite-parent-"));
      const dataDir = join(root, "nested", ".oke", "pgdata");
      process.env.OKE_PGLITE_URL = `${prefix}${dataDir}`;
      const db = store.sql("db", { schema: notesSchema });
      const app = oke({ name: "pglite-parent", stores: [db] });
      try {
        await app.boot({
          env: "test",
          startScheduler: false,
          config: { drivers: { store: { sql: "pglite" } } },
        });
        const sql = await app.bootResult?.store?.primarySql();
        expect(await sql?.query("select 1 as one")).toEqual([{ one: 1 }]);
        expect(existsSync(join(dataDir, "PG_VERSION"))).toBe(true);
      } finally {
        await app.stop();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("bindStore files fs multi-instance warn", () => {
  afterEach(() => {
    resetFilesFsWarnForTests();
  });

  test("warns once when files driver is fs", () => {
    const warnings: string[] = [];
    const prev = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const uploads = files("uploads");
      bindStore(
        {
          stores: [uploads],
          config: {
            drivers: {
              store: {
                files: { dev: "s3", test: "fs", prod: "s3" },
              },
            },
          },
        },
        "test",
        () => Date.now(),
        false,
      );
      bindStore(
        {
          stores: [uploads],
          config: {
            drivers: {
              store: {
                files: { dev: "s3", test: "fs", prod: "s3" },
              },
            },
          },
        },
        "test",
        () => Date.now(),
        false,
      );
      expect(warnings.some((w) => w.includes('drivers.store.files "fs"'))).toBe(true);
      expect(warnings.filter((w) => w.includes('drivers.store.files "fs"'))).toHaveLength(1);
    } finally {
      console.warn = prev;
    }
  });

  test("does not warn for memory or s3 files", () => {
    const warnings: string[] = [];
    const prev = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      bindStore(
        {
          stores: [files("uploads")],
          config: {
            drivers: {
              store: {
                files: { dev: "s3", test: "memory", prod: "s3" },
              },
            },
          },
        },
        "test",
        () => Date.now(),
        false,
      );
      expect(warnings.some((w) => w.includes('drivers.store.files "fs"'))).toBe(false);
    } finally {
      console.warn = prev;
    }
  });
});

describe("bindStore index driver resolution", () => {
  const prevIndex = process.env.OKE_INDEX_DRIVER;

  afterEach(() => {
    if (prevIndex === undefined) delete process.env.OKE_INDEX_DRIVER;
    else process.env.OKE_INDEX_DRIVER = prevIndex;
  });

  test("defaults to memory when no index driver is configured", () => {
    expect(resolveIndexDriverId({}, "test", false)).toBe("memory");
    expect(resolveIndexDriverId({}, "dev", true)).toBe("memory");
    expect(indexDriverFor("memory").id).toBe("memory");
  });

  test("config drivers.store.index is honoured per env", () => {
    const options = {
      config: {
        drivers: {
          store: {
            index: { dev: "meilisearch", test: "memory", prod: "meilisearch" },
          },
        },
      },
    };
    expect(resolveIndexDriverId(options, "test", false)).toBe("memory");
    expect(resolveIndexDriverId(options, "dev", true)).toBe("meilisearch");
    expect(resolveIndexDriverId(options, "prod", false)).toBe("meilisearch");
  });

  test("meilisearch resolves from config", () => {
    const options = {
      config: { drivers: { store: { index: { dev: "meilisearch", test: "meilisearch" } } } },
    };
    expect(resolveIndexDriverId(options, "test", false)).toBe("meilisearch");
    expect(resolveIndexDriverId(options, "dev", true)).toBe("meilisearch");
    expect(indexDriverFor("meilisearch").id).toBe("meilisearch");
  });

  test("docker mode honours OKE_INDEX_DRIVER override", () => {
    process.env.OKE_INDEX_DRIVER = "meilisearch";
    expect(resolveIndexDriverId({}, "dev", true)).toBe("meilisearch");
    expect(resolveIndexDriverId({}, "test", false)).toBe("memory");
  });

  test("indexDriverFor returns the configured driver and throws on unknown ids", () => {
    expect(indexDriverFor("meilisearch").id).toBe("meilisearch");
    expect(() => indexDriverFor("pgvector")).toThrow(/unknown index driver "pgvector"/);
    expect(() => indexDriverFor("chroma")).toThrow(/unknown index driver "chroma"/);
  });
});
