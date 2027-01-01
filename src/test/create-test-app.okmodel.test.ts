/**
 * `createTestApp` on an app whose `store.sql` is an OKModel schema: the store,
 * the engine state and `fx.store(db)` run on the process-wide PGlite. The
 * Manifest's table facts come from the schema value the app holds: no child
 * process, no facts file, and one `describe()` per schema however many apps
 * are created.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { z } from "zod";
import { signal } from "../elements/signal.ts";
import { inProcessDescribeCount } from "../schema-facts/describe.ts";
import { store } from "../elements/store/declare.ts";
import { resetStores } from "../elements/store/declare.ts";
import type { StoreRuntime } from "../elements/store.ts";
import * as storeBind from "../kernel/boot-bind/store.ts";
import { defineSeed, normalizeSeedFns } from "../elements/store/seed.ts";
import { oke } from "../kernel/app.ts";
import { createFx } from "../kernel/fx.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import { okeTables } from "../tables/index.ts";
import { createTestApp, type TestApp } from "./create-test-app.ts";

const tasks = table("tasks", {
  id: t.identity(),
  title: t.text(),
  done: t.boolean().default(false),
});
const audit = table("audit", { id: t.identity(), note: t.text() }, { tenancy: global("shared") });
const charges = table(
  "charges",
  { id: t.identity(), amount: t.integer() },
  { tenancy: global("shared") },
);

const appSchema = schema({
  tables: [...okeTables, tasks, audit, charges],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});
const db = store.sql("db", { schema: appSchema });

const fixtureRoot = new URL("../compiler/fixtures/okmodel-app", import.meta.url).pathname;

const widgets = table("widgets", { id: t.identity(), label: t.text() });
const modelSchema = schema({
  tables: [widgets],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

const taskAdded = signal.once("task-added", { retries: 1, deadLetter: true });

/** The app, rebuilt for each test so a flow's bindings never leak between them. */
function build() {
  resetBindings();
  resetFlowSeq();
  resetStores();
  const dbDecl = store.sql("db", { schema: appSchema });

  on(
    http.post("/tasks", { in: z.object({ title: z.string() }), out: z.object({ id: z.number() }) }),
    flow("tasks.create", {
      effects: { reads: ["sql:db"], writes: ["sql:db"], emits: ["task-added"] },
      do: async (input, fx) => {
        const row = await fx.store(dbDecl).tasks.insert({ title: input.title });
        await fx.emit(taskAdded, { id: Number(row.id), title: input.title });
        return { id: Number(row.id) };
      },
    }),
  );
  on(
    http.get("/tasks", { out: z.array(z.object({ id: z.number(), title: z.string() })) }),
    flow("tasks.list", {
      effects: { reads: ["sql:db"] },
      do: async (_input, fx) => {
        const rows = await fx.store(dbDecl).tasks.find({ limit: 50 });
        return rows.map((r) => ({ id: Number(r.id), title: r.title }));
      },
    }),
  );
  on(
    taskAdded,
    flow("tasks.audit", {
      effects: { writes: ["sql:db"] },
      do: async ({ title }, fx) => {
        await fx.store(dbDecl).audit.insert({ note: `added ${title}` });
      },
    }),
  );
  on(
    http.post("/tasks/:id/finish-later", { in: z.object({ id: z.string() }), out: z.boolean() }),
    flow("tasks.finishLater", {
      durable: true,
      effects: { reads: ["sql:db"], writes: ["sql:db"] },
      do: async ({ id }, fx) => {
        await fx.clock.sleep("window", "2m");
        await fx.step("finish", async () => {
          await fx.store(dbDecl).tasks.update({ where: { id }, set: { done: true } });
        });
        return true;
      },
    }),
  );
  on(
    http.post("/charges", {
      in: z.object({ amount: z.number() }),
      out: z.object({ id: z.number() }),
    }),
    flow("payments.charge", {
      idempotency: "required",
      effects: { writes: ["sql:db"] },
      do: async ({ amount }, fx) => {
        const row = await fx.store(dbDecl).charges.insert({ amount });
        return { id: Number(row.id) };
      },
    }),
  );

  return oke({
    name: "model-harness",
    stores: [dbDecl],
    gate: { auth: { tenant: true } },
    signals: [taskAdded],
    env: "test",
  });
}

let harness: TestApp | undefined;

beforeEach(() => {
  harness = undefined;
});
afterEach(async () => {
  await harness?.close();
});

async function boot(app = build()): Promise<TestApp> {
  harness = await createTestApp(app, { capability: "open" });
  return harness;
}

/** A fx for the app's store, as `oke db seed` opens it. */
function seedFx(app: TestApp) {
  return createFx({
    flow: "oke.db.seed",
    storeRuntime: app.app.bootResult!.store!,
  });
}

describe("createTestApp — OKModel app on the shared PGlite", () => {
  test("a boot that fails closes the store the harness built, and the next one works", async () => {
    const bind = storeBind.bindStore;
    const built: StoreRuntime[] = [];
    const spy = spyOn(storeBind, "bindStore").mockImplementation((...args) => {
      const runtime = bind(...args);
      built.push(runtime);
      return runtime;
    });
    const boom = new Error("runs store cannot open");
    try {
      const error = await createTestApp(build(), {
        capability: "open",
        boot: {
          runs: {
            driver: {
              id: "memory",
              open: async () => {
                throw boom;
              },
            },
          },
        },
      }).catch((e: unknown) => e);
      expect(error).toBe(boom);
      expect(built).toHaveLength(1);
      expect(built[0]!.model("db")).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    const app = await boot();
    expect(app.app.booted).toBe(true);
  });

  test("insert and find through fx.store(db).<table>, scoped to the caller's tenant", async () => {
    const app = await boot();
    const acme = await app.auth.loginAs({ tenantId: "acme" });
    const other = await app.auth.loginAs({ tenantId: "other" });

    const created = await app.api.tasks!.create!({ title: "ship" }, { as: acme });
    expect(created.error).toBeNull();
    expect(created.data).toEqual({ id: 1 });

    const mine = await app.api.tasks!.list!(undefined, { as: acme });
    expect(mine.data).toEqual([{ id: 1, title: "ship" }]);
    const theirs = await app.api.tasks!.list!(undefined, { as: other });
    expect(theirs.data).toEqual([]);
  });

  test("fx.emit + t.signals.drain() runs the consumer against the store", async () => {
    const app = await boot();
    const acme = await app.auth.loginAs({ tenantId: "acme" });
    await app.api.tasks!.create!({ title: "queued" }, { as: acme });
    await app.signals.drain();
    const fx = seedFx(app);
    const notes = await fx.store(db).audit.find({ limit: 10 });
    expect(notes.map((n) => n.note)).toEqual(["added queued"]);
  });

  test("a durable flow parks on a sleep and finishes after t.clock.advance", async () => {
    const app = await boot();
    const acme = await app.auth.loginAs({ tenantId: "acme" });
    const { data } = await app.api.tasks!.create!({ title: "later" }, { as: acme });
    const id = String((data as { id: number }).id);

    const parked = await app.api.tasks!.finishLater!({ id }, { as: acme });
    expect(parked.error).toBeNull();
    const done = () =>
      createFx({
        flow: "probe",
        storeRuntime: app.app.bootResult!.store!,
        tenantEnabled: true,
        tenant: { id: "acme" },
      })
        .store(db)
        .tasks.find({ limit: 5 });
    expect((await done())[0]!.done).toBe(false);

    await app.clock.advance("2m");
    await app.signals.drain();
    expect((await done())[0]!.done).toBe(true);
  });

  test("an idempotency key replays the stored response and writes once", async () => {
    const app = await boot();
    const call = () =>
      app.app.fetch(
        new Request("http://localhost/charges", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "checkout-attempt-0001",
          },
          body: JSON.stringify({ amount: 1000 }),
        }),
      );
    const first = await call();
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { id: number };
    const replay = await call();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    const rows = await seedFx(app).store(db).charges.find({ limit: 10 });
    expect(rows).toHaveLength(1);
  });

  test("defineSeed runs against the OKModel store of the harness", async () => {
    const app = await boot();
    const seed = defineSeed({
      essential: async (fx) => {
        await fx.store(db).audit.insert({ note: "seeded" });
      },
    });
    const fx = seedFx(app);
    for (const run of normalizeSeedFns(seed.essential)) await run(fx);
    const notes = await fx.store(db).audit.find({ limit: 10 });
    expect(notes.map((n) => n.note)).toEqual(["seeded"]);
  });
});

describe("createTestApp — two apps, one shared PGlite", () => {
  test("the second app starts empty: rows and identity counters do not carry over", async () => {
    const first = await createTestApp(build(), { capability: "open" });
    const u = await first.auth.loginAs({ tenantId: "acme" });
    await first.api.tasks!.create!({ title: "from the first" }, { as: u });
    await first.app.fetch(
      new Request("http://localhost/charges", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "first-app-key-0001" },
        body: JSON.stringify({ amount: 1 }),
      }),
    );
    await first.close();

    harness = await createTestApp(build(), { capability: "open" });
    const mine = await harness.api.tasks!.list!(undefined, {
      as: await harness.auth.loginAs({ tenantId: "acme" }),
    });
    expect(mine.data).toEqual([]);
    expect(await seedFx(harness).store(db).charges.find({ limit: 5 })).toEqual([]);
    // Identity counters restart, so ids are the same run after run.
    const again = await harness.api.tasks!.create!(
      { title: "again" },
      { as: await harness.auth.loginAs({ tenantId: "acme" }) },
    );
    expect(again.data).toEqual({ id: 1 });
    // Engine state is fresh too: the first app's idempotency key is unknown.
    const replay = await harness.app.fetch(
      new Request("http://localhost/charges", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "first-app-key-0001" },
        body: JSON.stringify({ amount: 1 }),
      }),
    );
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
  });

  test("a second app created while the first is open waits for t.close()", async () => {
    const first = await createTestApp(build(), { capability: "open" });
    harness = first;
    const started = Date.now();
    const second = createTestApp(build(), { capability: "open" });
    // Closing the first hands the database over; the second then boots.
    setTimeout(() => void first.close(), 200);
    const next = await second;
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    harness = next;
    expect(await next.api.tasks!.list!(undefined, { tenant: "t1" })).toEqual({
      data: [],
      error: null,
    });
  });

  test("app.stop() releases the database as t.close() does", async () => {
    const first = await createTestApp(build(), { capability: "open" });
    await first.app.stop();
    harness = await createTestApp(build(), { capability: "open" });
    expect(await harness.api.tasks!.list!(undefined, { tenant: "t1" })).toEqual({
      data: [],
      error: null,
    });
  });
});

describe("createTestApp — OKModel store", () => {
  beforeEach(() => {
    resetBindings();
    resetFlowSeq();
    resetStores();
  });
  afterEach(() => {
    resetBindings();
    resetFlowSeq();
    resetStores();
  });

  test("facts come from the loaded schema, once per process, with no facts file", async () => {
    const main = store.sql("main", { schema: modelSchema });
    const before = inProcessDescribeCount();
    const apps = [];
    for (let i = 0; i < 4; i++) {
      const app = oke({ name: `facts-${i}`, stores: [main], env: "test", startScheduler: false });
      apps.push(
        await createTestApp(app, {
          boot: { rootDir: fixtureRoot, config: { drivers: { store: { sql: "pglite" } } } },
        }),
      );
    }
    expect(inProcessDescribeCount() - before).toBe(1);
    expect(await Bun.file(`${fixtureRoot}/.oke/schema-facts.json`).exists()).toBe(false);
    for (const app of apps) await app.app.stop();
  }, 60_000);

  test("an app without an OKModel store never loads the facts module path", async () => {
    const before = inProcessDescribeCount();
    const app = oke({ name: "plain", env: "test", startScheduler: false });
    const harness = await createTestApp(app, { capability: "open" });
    expect(inProcessDescribeCount()).toBe(before);
    await harness.app.stop();
  });
});
