/**
 * Durable KV on `oke_kv` JSONB — round-trip, TTL purge, and what a runtime does without the engine tables.
 */

import { describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";
import { pgliteDriver } from "../drivers/pglite.ts";
import { memoryDrivers } from "../drivers/memory.ts";
import type { SqlDriver } from "../drivers/types.ts";
import { createEngineState } from "./index.ts";
import type { SqlKvNamespace } from "./kv.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import { store } from "../elements/store/declare.ts";
import { sqlErrorToFailure } from "../elements/store/sql-errors.ts";
import { createStoreRuntime, type KvStoreFxHandle } from "../elements/store/runtime.ts";

interface KvImpl {
  readonly name: string;
  readonly driverId: string;
  open(): Promise<KvFixture>;
}

interface KvFixture {
  /** A namespace on the shared database. */
  ns(namespace: string, now: () => number): Promise<SqlKvNamespace>;
  /** True when the row is physically stored, expired or not. */
  stored(namespace: string, key: string): Promise<boolean>;
  close(): Promise<void>;
}

const kvImpls: KvImpl[] = okeModelVariants().map((variant): KvImpl => ({
  name: `OKModel (${variant.name})`,
  driverId: "postgres",
  async open() {
    const model = await variant.open();
    const state = createEngineState(model.db);
    return {
      ns: (namespace, now) => state.kv(namespace, now),
      async stored(namespace, key) {
        return (await model.db.oke_kv.one({ where: { namespace, key } })) !== null;
      },
      close: () => model.close(),
    };
  },
}));

for (const impl of kvImpls) {
  describe(`oke_kv JSONB durable namespace — ${impl.name}`, () => {
    test("set/get/delete round-trips a JSON object", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        await ns.set("idemp", { orderId: "o1", n: 2 });
        expect(await ns.get("idemp")).toEqual({ orderId: "o1", n: 2 });
        expect(await ns.list("id")).toEqual(["idemp"]);
        expect(await ns.delete("idemp")).toBe(true);
        expect(await ns.get("idemp")).toBeUndefined();
      } finally {
        await fixture.close();
      }
    });

    test("delete reports whether a row was removed", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        expect(await ns.delete("nothing")).toBe(false);
        await ns.set("k", 1);
        expect(await ns.delete("k")).toBe(true);
        expect(await ns.delete("k")).toBe(false);
      } finally {
        await fixture.close();
      }
    });

    test("scalars, arrays, strings and JSON null round-trip", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        await ns.set("n", 42);
        await ns.set("s", "text");
        await ns.set("a", [1, { b: 2 }]);
        await ns.set("nil", null);
        expect(await ns.get("n")).toBe(42);
        expect(await ns.get("s")).toBe("text");
        expect(await ns.get("a")).toEqual([1, { b: 2 }]);
        expect(await ns.get("nil")).toBeNull();
        expect(await ns.get("absent")).toBeUndefined();
        await ns.set("nil", { replaced: true });
        expect(await ns.get("nil")).toEqual({ replaced: true });
        await ns.set("n", null);
        expect(await ns.get("n")).toBeNull();
      } finally {
        await fixture.close();
      }
    });

    test("set overwrites value and expiry", async () => {
      const fixture = await impl.open();
      let t = 1_000_000;
      try {
        const ns = await fixture.ns("ledger", () => t);
        await ns.set("k", "old", "5s");
        expect(await ns.ttlMs("k")).toBe(5_000);
        await ns.set("k", "new");
        expect(await ns.get("k")).toBe("new");
        expect(await ns.ttlMs("k")).toBeNull();
      } finally {
        await fixture.close();
      }
    });

    test("expired keys are invisible and purgeExpired removes the row", async () => {
      const fixture = await impl.open();
      let t = 1_000_000;
      try {
        const ns = await fixture.ns("ledger", () => t);
        await ns.set("fresh", { ok: true }, "5s");
        await ns.set("stale", { ok: false }, "1s");
        t += 1_500;
        expect(await ns.get("stale")).toBeUndefined();
        expect(await ns.get("fresh")).toEqual({ ok: true });
        const removed = await ns.purgeExpired();
        expect(removed).toBe(1);
        expect(await fixture.stored("ledger", "stale")).toBe(false);
        expect(await fixture.stored("ledger", "fresh")).toBe(true);
      } finally {
        await fixture.close();
      }
    });

    test("a key is expired at exactly its expiry instant", async () => {
      const fixture = await impl.open();
      let t = 1_000_000;
      try {
        const ns = await fixture.ns("ledger", () => t);
        await ns.set("k", "v", "1s");
        t += 999;
        expect(await ns.get("k")).toBe("v");
        expect(await ns.ttlMs("k")).toBe(1);
        expect(await ns.list("")).toEqual(["k"]);
        t += 1;
        expect(await ns.get("k")).toBeUndefined();
        expect(await ns.ttlMs("k")).toBeNull();
        expect(await ns.list("")).toEqual([]);
        expect(await ns.purgeExpired()).toBe(1);
        expect(await ns.purgeExpired()).toBe(0);
      } finally {
        await fixture.close();
      }
    });

    test("set purges expired rows of every namespace", async () => {
      const fixture = await impl.open();
      let t = 1_000_000;
      try {
        const a = await fixture.ns("a", () => t);
        const b = await fixture.ns("b", () => t);
        await a.set("gone", 1, "1s");
        await b.set("gone", 2, "1s");
        await b.set("kept", 3);
        t += 5_000;
        await a.set("now", 4);
        expect(await fixture.stored("a", "gone")).toBe(false);
        expect(await fixture.stored("b", "gone")).toBe(false);
        expect(await fixture.stored("b", "kept")).toBe(true);
      } finally {
        await fixture.close();
      }
    });

    test("opening a namespace purges what already expired", async () => {
      const fixture = await impl.open();
      let t = 1_000_000;
      try {
        const first = await fixture.ns("a", () => t);
        await first.set("gone", 1, "1s");
        t += 2_000;
        await fixture.ns("b", () => t);
        expect(await fixture.stored("a", "gone")).toBe(false);
      } finally {
        await fixture.close();
      }
    });

    test("namespaces do not see each other's keys", async () => {
      const fixture = await impl.open();
      try {
        const a = await fixture.ns("a", () => 1_000_000);
        const b = await fixture.ns("b", () => 1_000_000);
        await a.set("k", "from-a");
        expect(await b.get("k")).toBeUndefined();
        expect(await b.list("")).toEqual([]);
        expect(await b.delete("k")).toBe(false);
        expect(await a.get("k")).toBe("from-a");
      } finally {
        await fixture.close();
      }
    });

    test("list is sorted and filters by prefix; % and _ act as LIKE wildcards", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        for (const key of ["b", "a2", "a1", "ax", "50%", "5_x"]) await ns.set(key, key);
        expect(await ns.list()).toEqual(["50%", "5_x", "a1", "a2", "ax", "b"]);
        expect(await ns.list("a")).toEqual(["a1", "a2", "ax"]);
        // The prefix is a LIKE pattern: `%` matches anything, `_` one character.
        expect(await ns.list("a_")).toEqual(["a1", "a2", "ax"]);
        expect(await ns.list("%")).toEqual(["50%", "5_x", "a1", "a2", "ax", "b"]);
        expect(await ns.list("5%")).toEqual(["50%", "5_x"]);
        expect(await ns.list("zzz")).toEqual([]);
      } finally {
        await fixture.close();
      }
    });

    test("eval is not supported", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        await expect(ns.eval("return 1", [], [])).rejects.toThrow(/does not support eval/);
      } finally {
        await fixture.close();
      }
    });

    test("a database failure is mapped by its SQLSTATE", async () => {
      const fixture = await impl.open();
      try {
        const ns = await fixture.ns("ledger", () => 1_000_000);
        // `undefined` serialises to nothing, so the NOT NULL value column rejects it.
        const error = await ns.set("k", undefined).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        expect(error).toBeDefined();
        const failure = sqlErrorToFailure(error);
        expect(failure).toBeDefined();
        expect((error as { code?: unknown }).code).toBe("23502");
      } finally {
        await fixture.close();
      }
    });
  });
}

describe("oke_kv — OKModel cells are JSONB values", () => {
  for (const variant of okeModelVariants()) {
    test(`a cell holds the value, and a read gives what JSON keeps of it (${variant.name})`, async () => {
      const model = await variant.open();
      try {
        const ns = await createEngineState(model.db).kv("ledger", () => 1_000_000);
        const cell = async (key: string) =>
          (await model.db.oke_kv.one({ where: { namespace: "ledger", key } }))?.value;

        await ns.set("obj", { a: 1 });
        await ns.set("text", "5");
        await ns.set("date", new Date(0));
        await ns.set("map", new Map([["a", 1]]));
        expect(await cell("obj")).toEqual({ a: 1 });
        expect(await ns.get("text")).toBe("5");
        expect(await ns.get("date")).toBe("1970-01-01T00:00:00.000Z");
        expect(await ns.get("map")).toEqual({});

        // JSONB refuses U+0000: the write fails, it is not stored altered.
        const error = await ns.set("nul-char", "a\0b").catch((caught: unknown) => caught);
        expect((error as { code?: unknown }).code).toBe("22P05");
      } finally {
        await model.close();
      }
    });
  }
});

describe("oke_kv — OKModel error mapping", () => {
  for (const variant of okeModelVariants()) {
    test(`an OkmError keeps its kind and sqlstate under the mapped error (${variant.name})`, async () => {
      const model = await variant.open();
      try {
        const ns = await createEngineState(model.db).kv("ledger", () => 1_000_000);
        const error = (await ns.set("k", undefined).catch((caught: unknown) => caught)) as Error;
        expect(error.cause).toBeInstanceOf(OkmError);
        const cause = error.cause as OkmError;
        expect(cause.kind).toBe("not_null");
        expect(cause.sqlstate).toBe("23502");
        expect(model.db.oke_kv).toBeDefined();
      } finally {
        await model.close();
      }
    });
  }

  for (const variant of okeModelVariants()) {
    test(`the handle reports the driver id it is given (${variant.name})`, async () => {
      const model = await variant.open();
      try {
        const state = createEngineState(model.db);
        expect((await state.kv("a", () => 1)).driverId).toBe("postgres");
        expect((await state.kv("a", () => 1, "pglite")).driverId).toBe("pglite");
      } finally {
        await model.close();
      }
    });
  }
});

describe("oke_kv durable namespace — runtime", () => {
  const ledger = store.kv("ledger", { durable: true });
  const runtimeOn = (sql?: SqlDriver) => {
    const runtime = createStoreRuntime({
      drivers: { ...memoryDrivers, ...(sql === undefined ? {} : { sql }) },
      now: () => 1_000_000,
    });
    runtime.register(ledger);
    return runtime;
  };

  test("without engine tables a database driver stops with OKE1115", async () => {
    const runtime = runtimeOn(pgliteDriver);
    const error = await runtime.open(ledger).catch((caught: unknown) => caught);
    expect((error as { code?: unknown }).code).toBe(1115);
    await runtime.close();
  });

  test("with no SQL driver it is a process-local namespace on the runtime clock", async () => {
    const runtime = runtimeOn();
    const durable = (await runtime.open(ledger)) as KvStoreFxHandle;
    expect(durable.driverId).toBe("memory");
    await durable.set("idemp", { orderId: "o1" }, "1m");
    expect(await durable.get("idemp")).toEqual({ orderId: "o1" });
    expect(await durable.ttlMs("idemp")).toBe(60_000);
    await runtime.close();
  });
});
