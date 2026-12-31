/**
 * A flow's `tx` on the OKModel client settles a lost COMMIT by asking the server
 * (`onLostCommit: LostCommit.resolve`), per call, unless the caller chose.
 *
 * Here: what the wrapper passes, to which stores, and what an emit does for each
 * way a COMMIT ends. The lost COMMIT itself, against a real server, is
 * `store-lost-commit.postgres.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";
import { schema, table, t } from "okmodel/pg";
import { LostCommit } from "okmodel/pg/postgresjs";
import { open } from "okmodel/pg/pglite";
import { columnTenancy } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import type { SignalTransaction } from "../drivers/signal-types.ts";
import { store } from "../elements/store/declare.ts";
import type {
  LostCommitPolicy,
  ModelConnect,
  StoreModelClient,
} from "../elements/store/okmodel.ts";
import { loadLostCommitPolicy } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { okeTables } from "../tables/index.ts";
import { createFx } from "./fx.ts";
import { wrapModelTx } from "./fx-model-client.ts";

const RESOLVE = LostCommit.resolve;

/** The wrapped `tx` over a stub whose own `tx` records what it was given. */
function stub(behaviour: (args: unknown[], calls: unknown[][]) => Promise<unknown>) {
  const calls: unknown[][] = [];
  const client = {
    connected: Promise.resolve(),
    close: async () => {},
    tx: (...args: unknown[]) => {
      calls.push(args);
      return behaviour(args, calls);
    },
  } as unknown as StoreModelClient;
  return { client, calls };
}

const run = (args: unknown[]) => (args[args.length - 1] as (tx: unknown) => Promise<unknown>)({});

function policy(): LostCommitPolicy {
  return { resolve: RESOLVE, refused: false };
}

/** The signal outbox, recording how each transaction ended. */
function outbox() {
  const log: string[] = [];
  const beginSignal = async (): Promise<SignalTransaction> => ({
    write: async () => {},
    emit: async () => {},
    commit: async () => void log.push("publish"),
    rollback: async () => void log.push("drop"),
  });
  return { log, beginSignal };
}

describe("what the flow's tx passes", () => {
  test("tx(fn) gets onLostCommit: resolve, and the callback still runs", async () => {
    const { client, calls } = stub(async (args) => run(args));
    wrapModelTx(client, { lostCommit: policy() });
    const out = await (client as unknown as { tx(fn: () => Promise<number>): Promise<number> }).tx(
      async () => 7,
    );
    expect(out).toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0]![0]).toEqual({ onLostCommit: RESOLVE });
  });

  test("tx(options, fn) keeps the options and adds onLostCommit", async () => {
    const { client, calls } = stub(async (args) => run(args));
    wrapModelTx(client, { lostCommit: policy() });
    await (client as unknown as { tx(o: object, fn: () => Promise<void>): Promise<void> }).tx(
      { isolation: "serializable", retry: 2 },
      async () => {},
    );
    expect(calls[0]![0]).toEqual({ isolation: "serializable", retry: 2, onLostCommit: RESOLVE });
  });

  test("a caller's own onLostCommit is left alone, LostCommit.unknown included", async () => {
    const { client, calls } = stub(async (args) => run(args));
    wrapModelTx(client, { lostCommit: policy() });
    const tx = (client as unknown as { tx(o: object, fn: () => Promise<void>): Promise<void> }).tx;
    await tx.call(client, { onLostCommit: LostCommit.unknown }, async () => {});
    expect(calls[0]![0]).toEqual({ onLostCommit: LostCommit.unknown });
  });

  test("a store with no policy (PGlite) gets nothing added", async () => {
    const { client, calls } = stub(async (args) => run(args));
    wrapModelTx(client, {});
    const fn = async () => 1;
    await (client as unknown as { tx(fn: () => Promise<number>): Promise<number> }).tx(fn);
    expect(calls[0]).toEqual([fn]);
  });

  test("a store OKModel refuses it for (OKM1131) runs the call without it, and remembers", async () => {
    const refusal = () =>
      new OkmError("OKM1131", "tx() onLostCommit: LostCommit.resolve is not available on Neon.");
    const { client, calls } = stub(async (args) => {
      const first = args[0] as { onLostCommit?: unknown };
      if (typeof first === "object" && first !== null && "onLostCommit" in first) throw refusal();
      return run(args);
    });
    const p = policy();
    wrapModelTx(client, { lostCommit: p });
    const tx = (client as unknown as { tx(fn: () => Promise<number>): Promise<number> }).tx;
    expect(await tx.call(client, async () => 1)).toBe(1);
    expect(p.refused).toBe(true);
    expect(calls).toHaveLength(2);
    expect(await tx.call(client, async () => 2)).toBe(2);
    // Remembered: the second call went straight through, with no refused attempt.
    expect(calls).toHaveLength(3);
    expect(calls[2]).toHaveLength(1);
  });

  test("OKM1131 thrown by the caller's own code is not a refusal and is not retried", async () => {
    const { client, calls } = stub(async (args) => run(args));
    const p = policy();
    wrapModelTx(client, { lostCommit: p });
    const tx = (client as unknown as { tx(fn: () => Promise<void>): Promise<void> }).tx;
    await expect(
      tx.call(client, async () => {
        throw new OkmError("OKM1131", "from the callback");
      }),
    ).rejects.toThrow("from the callback");
    expect(calls).toHaveLength(1);
    expect(p.refused).toBe(false);
  });

  test("another error from tx is rethrown untouched", async () => {
    const { client, calls } = stub(async () => {
      throw new OkmError("OKM1111", "no interactive transactions");
    });
    const p = policy();
    wrapModelTx(client, { lostCommit: p });
    await expect(
      (client as unknown as { tx(fn: () => Promise<void>): Promise<void> }).tx(async () => {}),
    ).rejects.toThrow("no interactive transactions");
    expect(calls).toHaveLength(1);
    expect(p.refused).toBe(false);
  });
});

describe("an emit publishes only after a COMMIT that resolved as committed", () => {
  const lostReply = () =>
    new OkmError("OKM1401", "The commit was sent and its result never arrived.", {
      kind: "outcome_unknown",
    });
  const rolledBack = () =>
    new OkmError("OKM1102", "connection lost before COMMIT", { kind: "unavailable" });

  test("committed: the callback's value comes back and the emits publish", async () => {
    const box = outbox();
    // OKModel resolved a lost reply as committed: tx() simply returns.
    const { client } = stub(async (args) => run(args));
    wrapModelTx(client, { lostCommit: policy(), beginSignal: box.beginSignal });
    const out = await (client as unknown as { tx(fn: () => Promise<string>): Promise<string> }).tx(
      async () => "done",
    );
    expect(out).toBe("done");
    expect(box.log).toEqual(["publish"]);
  });

  test("rolled back: the failure is thrown and the emits are dropped", async () => {
    const box = outbox();
    const { client } = stub(async (args) => {
      await run(args);
      throw rolledBack();
    });
    wrapModelTx(client, { lostCommit: policy(), beginSignal: box.beginSignal });
    await expect(
      (client as unknown as { tx(fn: () => Promise<void>): Promise<void> }).tx(async () => {}),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(box.log).toEqual(["drop"]);
  });

  test("unknown (a check that could not reach the server): thrown, emits dropped", async () => {
    const box = outbox();
    const { client } = stub(async (args) => {
      await run(args);
      throw lostReply();
    });
    wrapModelTx(client, { lostCommit: policy(), beginSignal: box.beginSignal });
    await expect(
      (client as unknown as { tx(fn: () => Promise<void>): Promise<void> }).tx(async () => {}),
    ).rejects.toMatchObject({ kind: "outcome_unknown" });
    expect(box.log).toEqual(["drop"]);
  });

  test("a refused option still reaches the outbox as one transaction: one publish", async () => {
    const box = outbox();
    const { client } = stub(async (args) => {
      const first = args[0] as { onLostCommit?: unknown };
      if (typeof first === "object" && first !== null && "onLostCommit" in first) {
        throw new OkmError("OKM1131", "not available");
      }
      return run(args);
    });
    wrapModelTx(client, { lostCommit: policy(), beginSignal: box.beginSignal });
    await (client as unknown as { tx(fn: () => Promise<void>): Promise<void> }).tx(async () => {});
    expect(box.log).toEqual(["publish"]);
  });
});

describe("which stores get the policy", () => {
  test("pglite: none. Every other adapter: its own LostCommit.resolve, not yet refused", async () => {
    expect(await loadLostCommitPolicy("pglite")).toBeUndefined();
    for (const adapter of ["bun", "postgresjs"] as const) {
      const found = await loadLostCommitPolicy(adapter);
      expect(found?.refused).toBe(false);
      expect(found?.resolve).toEqual({ "~lost": "resolve" });
    }
  });
});

describe("an adapter that cannot be loaded", () => {
  test("gives no policy and does not fail", async () => {
    // `pg` and `@neondatabase/serverless` are optional peers; a start that cannot load one
    // here must still start (the store's own open reports a missing peer, not this).
    for (const adapter of ["pg", "neon", "nope"] as const) {
      const found = await loadLostCommitPolicy(adapter as never);
      if (found !== undefined) expect(found.refused).toBe(false);
    }
  });
});

describe("through the runtime and fx.store(db)", () => {
  const tasks = table("tasks", { id: t.identity(), title: t.text() });
  const appSchema = schema({
    tables: [...okeTables, tasks],
    tenancy: columnTenancy({ key: "orgId", type: "text" }),
  });
  const db = store.sql("db", { schema: appSchema });

  let harness: { readonly db: object; close(): Promise<void> };

  beforeAll(async () => {
    const pool = await open();
    // A pool with no way to ask whether a COMMIT landed, as Neon's: OKModel refuses
    // `LostCommit.resolve` on it. PGlite itself takes it.
    Object.defineProperty(pool, "outcome", { value: undefined });
    harness = await testing(pool, { schema: appSchema });
  }, 30_000);
  afterAll(async () => {
    await harness.close();
  });

  async function runtimeOn(adapter: "pglite" | "postgresjs"): Promise<StoreRuntime> {
    const root = new Proxy(harness.db as object, {
      get(target, key) {
        if (key === "close") return async () => {};
        return Reflect.get(target, key);
      },
    });
    const connect: ModelConnect = () => root;
    const runtime = createStoreRuntime({
      drivers: {
        sql: pgliteDriver,
        kv: memoryDrivers.kv,
        files: memoryDrivers.files,
        index: memoryDrivers.index,
      },
      sqlUrl: "memory://",
      modelAdapter: adapter,
      modelConnect: async () => connect,
    });
    runtime.register(db);
    await runtime.startModels();
    return runtime;
  }

  function clientOn(runtime: StoreRuntime, tenant: string) {
    return createFx({
      flow: "flows.lost",
      effects: { reads: ["sql:tasks"], writes: ["sql:tasks"] },
      storeRuntime: runtime,
      tenantEnabled: true,
      tenant: { id: tenant },
    }).store(db);
  }

  test("PGlite: no policy, so tx works with no option to refuse", async () => {
    const runtime = await runtimeOn("pglite");
    try {
      expect(runtime.lostCommit()).toBeUndefined();
      const client = clientOn(runtime, "t-pglite");
      await client.tx(async (tx) => {
        await tx.tasks.insert({ title: "kept" });
      });
      expect(await client.tasks.count({})).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  test("an adapter that cannot resolve (OKModel refuses with OKM1131): tx works, nothing fails, and the option is dropped for good", async () => {
    // The harness pool cannot ask, so OKModel refuses `LostCommit.resolve` as it does on Neon.
    const runtime = await runtimeOn("postgresjs");
    try {
      const policy = runtime.lostCommit();
      expect(policy?.refused).toBe(false);
      const client = clientOn(runtime, "t-refused");
      // The option reached OKModel (it refused: that is what flips the flag), and the
      // call still ran, once, without it.
      expect(await client.tx(async (tx) => (await tx.tasks.insert({ title: "one" })).title)).toBe(
        "one",
      );
      expect(policy?.refused).toBe(true);
      await client.tx(async (tx) => {
        await tx.tasks.insert({ title: "two" });
      });
      expect(await client.tasks.count({})).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  test("a failing callback on a refused store is the callback's failure, once", async () => {
    const runtime = await runtimeOn("postgresjs");
    try {
      const client = clientOn(runtime, "t-refused-fail");
      let runs = 0;
      await expect(
        client.tx(async () => {
          runs += 1;
          throw new Error("callback failed");
        }),
      ).rejects.toThrow("callback failed");
      expect(runs).toBe(1);
    } finally {
      await runtime.close();
    }
  });
});
