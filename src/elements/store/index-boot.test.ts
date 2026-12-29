/**
 * End-to-end `store.index()` boot wiring — the configured driver resolves at
 * real boot (memory for tests, meilisearch over its own URL).
 */

import { describe, expect, test } from "bun:test";
import { bindStore } from "../../kernel/boot-bind/store.ts";
import { index as declareIndex, type VectorIndexStoreFxHandle } from "../store.ts";

const WRITE_CTX = (name: string) => ({
  effects: { reads: [`index:${name}` as const], writes: [`index:${name}` as const] },
});


describe("store.index boot wiring — memory", () => {
  test("boot with no configured index driver resolves memory end to end", async () => {
    const kb = declareIndex("kb", { dims: 3 });
    const runtime = bindStore({ stores: [kb] }, "test", () => Date.now());
    const handle = (await runtime.open(kb, WRITE_CTX("kb"))) as VectorIndexStoreFxHandle;
    expect(handle.driverId).toBe("memory");
    await handle.upsert("near", [1, 0, 0]);
    await handle.upsert("far", [0, 1, 0]);
    const hits = await handle.search([1, 0, 0], 2);
    expect(hits[0]?.id).toBe("near");
    await runtime.close();
  });
});

describe("store.index boot wiring — fail loud", () => {
  test("meilisearch without OKE_STORE_INDEX_URL throws at bind — never sqlUrl, never memory", () => {
    const prev = process.env.OKE_STORE_INDEX_URL;
    delete process.env.OKE_STORE_INDEX_URL;
    try {
      const kb = declareIndex("kb");
      expect(() =>
        bindStore(
          { config: { drivers: { store: { index: { test: "meilisearch" } } } }, stores: [kb] },
          "test",
          () => Date.now(),
        ),
      ).toThrow(/OKE_STORE_INDEX_URL/);
    } finally {
      if (prev === undefined) delete process.env.OKE_STORE_INDEX_URL;
      else process.env.OKE_STORE_INDEX_URL = prev;
    }
  });

  test("meilisearch binds its own URL + key (never the sql connection)", async () => {
    const prevUrl = process.env.OKE_STORE_INDEX_URL;
    const prevKey = process.env.OKE_STORE_INDEX_KEY;
    process.env.OKE_STORE_INDEX_URL = "http://127.0.0.1:7700";
    process.env.OKE_STORE_INDEX_KEY = "master-key";
    try {
      const kb = declareIndex("kb");
      const runtime = bindStore(
        { config: { drivers: { store: { index: { test: "meilisearch" } } } }, stores: [kb] },
        "test",
        () => Date.now(),
      );
      // No live server in unit tests: opening must fail loud (unreachable),
      // proving the binding pointed at HTTP, not silently degraded to memory.
      await expect(runtime.open(kb, WRITE_CTX("kb"))).rejects.toThrow(/meilisearch index/);
      await runtime.close();
    } finally {
      if (prevUrl === undefined) delete process.env.OKE_STORE_INDEX_URL;
      else process.env.OKE_STORE_INDEX_URL = prevUrl;
      if (prevKey === undefined) delete process.env.OKE_STORE_INDEX_KEY;
      else process.env.OKE_STORE_INDEX_KEY = prevKey;
    }
  });
});
