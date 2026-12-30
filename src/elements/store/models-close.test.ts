/**
 * `close()` while `startModels()` runs: whatever the start was waiting for, no
 * client, cache watch or audit prune opens after the close, and none stays open.
 */
import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";

import { pgliteDriver } from "../../drivers/pglite.ts";
import { store } from "./declare.ts";
import { AUDIT_PRUNE, type OkModelSchemaLike } from "./okmodel-schema.ts";
import type { ModelConnect } from "./okmodel.ts";
import { createStoreRuntime } from "./runtime.ts";

const built = schema({
  tables: [
    table("notes", { id: t.text().primaryKey() }, { tenancy: global("test"), watch: watch() }),
  ],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
/** Declares the prune function, as `audit()` does. */
const appSchema = {
  ...built,
  tables: [...built.tables, { [AUDIT_PRUNE]: true }],
} as unknown as OkModelSchemaLike;

type Point = "probe" | "import" | "connected" | "watch";

/** A runtime on a fake connect that logs what opens. `held` stops the start at one point. */
function setup(held?: Point) {
  const log: string[] = [];
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const at = async (point: Point): Promise<void> => {
    if (point !== held) return;
    reached.resolve();
    await gate.promise;
  };
  const connect: ModelConnect = () => {
    log.push("client +");
    const client = {
      connected: at("connected"),
      // Closing a client ends its connect, as a real one does.
      close: async () => {
        log.push("client -");
        gate.resolve();
      },
      unscoped: () => client,
      tx: async () => {
        log.push("prune");
        return 0;
      },
      notes: {
        watch: () => {
          log.push("watch +");
          return { run: () => at("watch"), stop: async () => void log.push("watch -") };
        },
      },
    };
    return client;
  };
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver },
    sqlUrl: "postgres://app@127.0.0.1:1/none",
    modelAdapter: "pglite",
    modelConnect: async () => {
      await at("import");
      return connect;
    },
    appRole: {
      probe: async () => {
        log.push("probe");
        await at("probe");
        return { name: "app", superuser: false, bypassRls: false, ownsTables: false } as never;
      },
    },
  });
  runtime.register(store.sql("main", { schema: appSchema as never }));
  const count = (event: string) => log.filter((entry) => entry === event).length;
  return { runtime, log, count, reached: reached.promise, release: () => gate.resolve() };
}

type Setup = ReturnType<typeof setup>;

/** Nothing opened since `closedAt`, everything opened is closed, and a new start works. */
async function expectClosed({ runtime, log, count }: Setup, start: Promise<void>): Promise<void> {
  const closedAt = log.length;
  await start;
  await Bun.sleep(0);
  expect(log.slice(closedAt)).toEqual([]);
  expect(count("client -")).toBeGreaterThanOrEqual(count("client +"));
  expect(count("watch -")).toBe(count("watch +"));
  expect(runtime.model("main")).toBeUndefined();

  log.length = 0;
  await runtime.startModels();
  expect(runtime.model("main")).toBeDefined();
  expect([count("client +"), count("watch +"), count("prune")]).toEqual([1, 1, 1]);
  await runtime.close();
  expect(count("watch -")).toBe(1);
  expect(runtime.model("main")).toBeUndefined();
}

describe("close during startModels", () => {
  test("after any number of microtasks", async () => {
    // The modules are loaded once, so from here a start is microtasks only.
    const warm = setup();
    await warm.runtime.startModels();
    await warm.runtime.close();

    let settled = false;
    let ticks = 0;
    for (; !settled; ticks++) {
      const each = setup();
      const start = each.runtime.startModels().then(() => {
        settled = true;
      });
      for (let i = 0; i < ticks; i++) await null;
      const before: boolean = settled;
      await each.runtime.close();
      await expectClosed(each, start);
      settled = before;
      if (ticks > 1_000) throw new Error("the start never settled in microtasks");
    }
    expect(ticks).toBeGreaterThan(10);
  });

  for (const point of ["probe", "import", "connected", "watch"] as const) {
    test(`while it waits for the ${point}`, async () => {
      const each = setup(point);
      const start = each.runtime.startModels();
      await each.reached;
      const closing = each.runtime.close();
      await Bun.sleep(1); // The close gets as far as it can.
      each.release();
      await closing;
      await expectClosed(each, start);
    });
  }

  test("a start that begins while the close runs opens nothing that stays", async () => {
    const each = setup("watch");
    const first = each.runtime.startModels();
    await each.reached;
    const closing = each.runtime.close();
    const second = each.runtime.startModels();
    await Bun.sleep(1);
    each.release();
    await closing;
    await expectClosed(
      each,
      Promise.all([first, second]).then(() => undefined),
    );
  });
});
