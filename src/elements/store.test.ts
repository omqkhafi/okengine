/**
 * Store element: facets, the refusal of a `store.sql` with no OKModel schema,
 * tier-1 invalidation from effects, and the Console's PII masking.
 */

import { describe, expect, test } from "bun:test";
import { schema, t, table } from "okmodel/pg";
import type { Effects } from "../manifest/types.ts";
import {
  buildClassificationMap,
  classify,
  computedCacheKey,
  createStoreCache,
  createStoreRuntime,
  isInvalidatedByWrite,
  maskRows,
  PII_MASK,
  store,
  tier1KeysForReads,
} from "./store.ts";

const notesSchema = schema({
  tables: [table("notes", { id: t.text().primaryKey(), email: t.text() })],
});

describe("store facets", () => {
  test("declares sql · kv · files · index with resource refs", () => {
    expect(store.sql("notes", { schema: notesSchema }).ref).toBe("sql:notes");
    expect(store.kv("sessions").ref).toBe("kv:sessions");
    expect(store.kv("ledger", { durable: true }).durable).toBe(true);
    expect(store.kv("sessions").durable).toBeUndefined();
    expect(store.files("uploads").ref).toBe("files:uploads");
    expect(store.index("kb", { dims: 8 }).ref).toBe("index:kb");
  });

  test.each([
    ["no options", undefined],
    ["no schema", {}],
    ["an empty object", { schema: {} }],
    ["a record of tables", { schema: { notes: table("notes", { id: t.text().primaryKey() }) } }],
  ])("store.sql with %s throws at declaration, naming the store and what to pass", (_, options) => {
    const declare = () => store.sql("shop", options as never);
    expect(declare).toThrow(TypeError);
    expect(declare).toThrow(
      /store\.sql\("shop"\) needs an OKModel schema\. Pass \{ schema: schema\(/,
    );
  });
});

describe("tier-1 cache invalidation from effects", () => {
  test("auto-invalidation fires on exactly the writes touching the read's keys", () => {
    const cache = createStoreCache();
    const readEffects: Effects = { reads: ["sql:notes"] };
    const keys = tier1KeysForReads(readEffects);
    expect(keys).toEqual([computedCacheKey("sql:notes")]);

    cache.set({
      tier: 1,
      key: keys[0]!,
      value: [{ id: "n1" }],
      resources: ["sql:notes"],
      expiresAt: null,
    });
    cache.set({
      tier: 1,
      key: computedCacheKey("sql:orders"),
      value: [],
      resources: ["sql:orders"],
      expiresAt: null,
    });
    cache.set({
      tier: 3,
      key: "fx-rate:USD-SAR",
      value: 3.75,
      resources: [],
      expiresAt: null,
    });

    expect(isInvalidatedByWrite(keys[0]!, { writes: ["sql:notes"] })).toBe(true);
    expect(isInvalidatedByWrite(keys[0]!, { writes: ["sql:orders"] })).toBe(false);

    const event = cache.invalidateFromEffects({ writes: ["sql:notes"] });
    expect(event.keys).toEqual([computedCacheKey("sql:notes")]);
    expect(cache.get(computedCacheKey("sql:notes"))).toBeUndefined();
    expect(cache.get<unknown[]>(computedCacheKey("sql:orders"))).toEqual([]);
    expect(cache.get<number>("fx-rate:USD-SAR")).toBe(3.75);
  });

  test("runtime putTier1 + onWriteEffects", async () => {
    const runtime = createStoreRuntime({
      drivers: {},
    });
    const keys = runtime.putTier1({ reads: ["sql:notes"] }, ["cached"]);
    expect(runtime.cache.get<string[]>(keys[0]!)).toEqual(["cached"]);
    const ev = runtime.onWriteEffects({ writes: ["sql:notes"] });
    expect(ev.keys).toEqual(keys);
    await runtime.close();
  });
});

describe("PII masking (the Console's row reads)", () => {
  test("maskRows uses schema classification, not hard-coded names", () => {
    const map = buildClassificationMap({
      users: { phone: classify({ pii: true }) },
    });
    const masked = maskRows([{ id: "1", phone: "555", name: "Ada" }], {
      classifications: map,
      table: "users",
    });
    expect(masked[0]).toEqual({ id: "1", phone: PII_MASK, name: "Ada" });
  });

  test("maskRows aliases ownerEmail / owner_email so raw SQL cannot leak", () => {
    const fromJs = buildClassificationMap({
      views: { ownerEmail: classify({ pii: true }) },
    });
    const fromSql = buildClassificationMap({
      views: { owner_email: classify({ pii: true }) },
    });
    expect(
      maskRows([{ id: "v1", owner_email: "aria@keel.dev" }], {
        classifications: fromJs,
        table: "views",
      })[0],
    ).toEqual({ id: "v1", owner_email: PII_MASK });
    expect(
      maskRows([{ id: "v1", ownerEmail: "ben@keel.dev" }], {
        classifications: fromSql,
        table: "views",
      })[0],
    ).toEqual({ id: "v1", ownerEmail: PII_MASK });
  });
});
