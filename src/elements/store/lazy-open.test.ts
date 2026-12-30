/**
 * The first open of a facet is shared: callers that arrive while it runs get the
 * same handle, and `close()` closes that one.
 */
import { describe, expect, test } from "bun:test";

import { memoryFilesDriver, memoryIndexDriver, memoryKvDriver } from "../../drivers/memory.ts";
import type { SqlConnection, SqlDriver } from "../../drivers/types.ts";
import { store } from "./declare.ts";
import { createStoreRuntime, type KvStoreFxHandle, type StoreRuntime } from "./runtime.ts";

interface Counts {
  opened: number;
  closed: number;
}

/** Holds every open until `release`, counts opens and closes, and fails the first `failures`. */
function gate(failures = 0) {
  const counts: Counts = { opened: 0, closed: 0 };
  const held = Promise.withResolvers<void>();
  async function open<T extends { close(): Promise<void> }>(make: () => Promise<T>): Promise<T> {
    const attempt = ++counts.opened;
    await held.promise;
    if (attempt <= failures) throw new Error("not reachable");
    const real = await make();
    return {
      ...real,
      async close() {
        counts.closed += 1;
        await real.close();
      },
    };
  }
  return { counts, open, release: () => held.resolve() };
}

const carts = store.kv("carts");
const uploads = store.files("uploads");
const docs = store.index("docs", { dims: 3 });

type Gate = ReturnType<typeof gate>;
const facets: Record<string, (g: Gate) => { runtime: StoreRuntime; use(): Promise<unknown> }> = {
  kv: (g) => {
    const runtime = createStoreRuntime({
      drivers: {
        kv: { ...memoryKvDriver, open: (o) => g.open(() => memoryKvDriver.open(o)) },
      },
    });
    return { runtime, use: () => runtime.open(carts) };
  },
  files: (g) => {
    const runtime = createStoreRuntime({
      drivers: {
        files: { ...memoryFilesDriver, open: (o) => g.open(() => memoryFilesDriver.open(o)) },
      },
    });
    return { runtime, use: () => runtime.open(uploads) };
  },
  index: (g) => {
    const runtime = createStoreRuntime({
      drivers: {
        index: { ...memoryIndexDriver, open: (o) => g.open(() => memoryIndexDriver.open(o)) },
      },
    });
    return { runtime, use: () => runtime.open(docs) };
  },
  sql: (g) => {
    const driver: SqlDriver = {
      id: "pglite",
      facet: "sql",
      connect: () => g.open(async () => ({ close: async () => {} }) as unknown as SqlConnection),
    };
    const runtime = createStoreRuntime({ drivers: { sql: driver } });
    return { runtime, use: () => runtime.primarySql() };
  },
};

for (const [facet, setup] of Object.entries(facets)) {
  describe(`first open — ${facet}`, () => {
    test("concurrent first calls open once, and close closes once", async () => {
      const g = gate();
      const { runtime, use } = setup(g);
      const calls = Promise.all([use(), use(), use()]);
      g.release();
      await calls;
      await use();
      expect(g.counts).toEqual({ opened: 1, closed: 0 });
      await runtime.close();
      expect(g.counts).toEqual({ opened: 1, closed: 1 });
    });

    test("a failed first open is forgotten and the next call retries", async () => {
      const g = gate(1);
      const { runtime, use } = setup(g);
      g.release();
      const first = await Promise.allSettled([use(), use()]);
      expect(first.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      await use();
      await runtime.close();
      expect(g.counts).toEqual({ opened: 2, closed: 1 });
    });

    test("close during an open closes what it opened, and a later call opens again", async () => {
      const g = gate();
      const { runtime, use } = setup(g);
      const opening = use();
      const closing = runtime.close();
      await Bun.sleep(1); // the close gets as far as it can without the open
      g.release();
      await Promise.all([opening, closing]);
      expect(g.counts).toEqual({ opened: 1, closed: 1 });
      await use();
      await runtime.close();
      expect(g.counts).toEqual({ opened: 2, closed: 2 });
    });
  });
}

test("three first callers of a memory namespace write to one map", async () => {
  const runtime = createStoreRuntime({ drivers: { kv: memoryKvDriver } });
  await Promise.all(
    ["a", "b", "c"].map(async (key) => {
      const handle = (await runtime.open(carts)) as KvStoreFxHandle;
      await handle.set(key, key);
    }),
  );
  const handle = (await runtime.open(carts)) as KvStoreFxHandle;
  expect((await handle.list()).sort()).toEqual(["a", "b", "c"]);
  await runtime.close();
});
