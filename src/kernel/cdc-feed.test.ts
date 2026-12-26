/**
 * `changed()` boot checks and the feed plumbing that needs no database: which
 * flows follow which tables, what a table without a feed or a tenant table says,
 * the ordering key, and how a refused feed start reads. The feed runs here on
 * PGlite, two tenants and a global table; against real PostgreSQL it is
 * `cdc-feed.postgres.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, compositeTenancy, global } from "okmodel/tenancy";

import type { SignalBus } from "../drivers/signal-types.ts";
import { sql } from "../elements/store/declare.ts";
import { okeTables } from "../tables/index.ts";
import { createTestApp } from "../test/create-test-app.ts";
import { oke } from "./app.ts";
import type { CdcPayload } from "./cdc-payload.ts";
import { flow, type AnyFlowDef } from "./flow.ts";
import { resetBindings, type Binding } from "./on.ts";
import {
  cdcOrderingKey,
  cdcSignalDecls,
  cdcSignalName,
  cdcTargets,
  planCdcFeeds,
  startCdcFeed,
} from "./cdc-feed.ts";

const tenancy = columnTenancy({ key: "tenantId", type: "text" });
const feed = watch({ feed: { keep: "1d" } });
const fed = table("fed", { id: t.text().primaryKey() }, { tenancy: global("t"), watch: feed });
const bare = table("bare", { id: t.text().primaryKey() }, { tenancy: global("t") });
const pushOnly = table(
  "push_only",
  { id: t.text().primaryKey() },
  { tenancy: global("t"), watch: watch() },
);
const owned = table("owned", { id: t.text().primaryKey() }, { watch: feed });

const app = sql("app", { schema: schema({ tables: [fed, bare, pushOnly, owned], tenancy }) });
const fedFlat = table("fed", { id: t.text().primaryKey() }, { watch: feed });
const plainApp = sql("plain", { schema: schema({ tables: [fedFlat] }) });
const stores = [app, plainApp];

const target = (flowName: string, tableName: string, store?: string) => ({
  flow: flowName,
  table: tableName,
  ...(store !== undefined ? { store } : {}),
});

describe("planCdcFeeds", () => {
  test("groups flows by the table they follow", () => {
    const plan = planCdcFeeds(
      [target("a", "fed", "app"), target("b", "fed", "app"), target("a", "fed", "app")],
      [app],
    );
    expect(plan).toEqual([{ store: "app", table: "fed", flows: ["a", "b"] }]);
  });

  test("a table with no feed is a boot error naming the table and the fix", () => {
    for (const name of ["bare", "push_only"]) {
      let message = "";
      try {
        planCdcFeeds([target("audit", name, "app")], [app]);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toStartWith("oke boot: ");
      expect(message).toContain(`changed() flow "audit"`);
      expect(message).toContain(`table "${name}"`);
      expect(message).toContain("no change feed");
      expect(message).toContain(`watch({ feed: { keep: "7d" } })`);
      expect(message).toContain("oke migrate");
    }
  });

  test("a table that is not in an OKModel store is a boot error", () => {
    expect(() => planCdcFeeds([target("audit", "missing", "app")], [app])).toThrow(
      /table "missing", which is not a table of an OKModel store\.sql/,
    );
    expect(() => planCdcFeeds([target("audit", "fed", "nope")], [app])).toThrow(/not a table/);
  });

  test("a tenant table is planned with its tenancy key; a global one has none", () => {
    expect(planCdcFeeds([target("audit", "owned", "app")], [app])).toEqual([
      { store: "app", table: "owned", flows: ["audit"], tenantKey: "tenantId" },
    ]);
    expect(planCdcFeeds([target("audit", "fed", "app")], [app])[0]).not.toHaveProperty("tenantKey");
    // The same table of a schema with no tenancy has no tenant.
    const flat = sql("flat", { schema: schema({ tables: [owned] }) });
    expect(planCdcFeeds([target("audit", "owned", "flat")], [flat])[0]).not.toHaveProperty(
      "tenantKey",
    );
  });

  test("a composite-tenancy table is a boot error: a flow runs in one tenant id", () => {
    const composite = sql("c", {
      schema: schema({
        tables: [owned],
        tenancy: compositeTenancy({ key: ["orgId", "projectId"], type: "text" }),
      }),
    });
    expect(() => planCdcFeeds([target("audit", "owned", "c")], [composite])).toThrow(
      /table "owned" \(store "c"\), which is a table with composite tenancy\..*\(orgId, projectId\)/,
    );
  });

  test("every problem is listed at once", () => {
    let message = "";
    try {
      planCdcFeeds([target("a", "bare", "app"), target("b", "push_only", "app")], [app]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.split("\n")).toHaveLength(2);
    expect(message).toContain('flow "a"');
    expect(message).toContain('flow "b"');
  });

  test("an unnamed store is found by the table; two stores with it are ambiguous", () => {
    expect(planCdcFeeds([target("a", "fed")], [app])).toEqual([
      { store: "app", table: "fed", flows: ["a"] },
    ]);
    expect(() => planCdcFeeds([target("a", "fed")], stores)).toThrow(
      /which is in more than one store \("app", "plain"\)/,
    );
    // Naming the store settles it.
    expect(planCdcFeeds([target("a", "fed", "plain")], stores)).toEqual([
      { store: "plain", table: "fed", flows: ["a"] },
    ]);
  });
});

describe("cdc job names and keys", () => {
  test("the ordering key is the table and the key, in a fixed field order", () => {
    expect(cdcOrderingKey("orders", { id: "o1" })).toBe('orders:[["id","o1"]]');
    expect(cdcOrderingKey("m", { b: 2, a: 1 })).toBe(cdcOrderingKey("m", { a: 1, b: 2 }));
    expect(cdcOrderingKey("m", { id: 10n })).toBe('m:[["id","10"]]');
    expect(cdcOrderingKey("m", {})).toBe("m:");
    expect(cdcOrderingKey("a", { id: "1" })).not.toBe(cdcOrderingKey("b", { id: "1" }));
  });

  test("one once signal per changed() flow", () => {
    const f = (name: string) => flow(name, { do: () => {} });
    const bindings: Binding[] = [
      { trigger: { kind: "cdc", table: "fed", store: "app", grants: ["x:y"] }, flow: f("one") },
      { trigger: { kind: "cdc", table: "fed", store: "app" }, flow: f("two") },
      { trigger: { kind: "internal" }, flow: f("three") },
    ];
    expect(cdcTargets(bindings)).toEqual([
      { flow: "one", table: "fed", store: "app" },
      { flow: "two", table: "fed", store: "app" },
    ]);
    const decls = cdcSignalDecls(bindings, (b) => (b.trigger as { grants?: string[] }).grants);
    expect(decls.map((d) => [d.name, d.delivery, d.grants])).toEqual([
      [cdcSignalName("one"), "once", ["x:y"]],
      [cdcSignalName("two"), "once", undefined],
    ]);
  });
});

describe("startCdcFeed refusals", () => {
  function start(runError: unknown) {
    const stopped: string[] = [];
    const consumers = new Set<string>();
    const bus = {
      async subscribe(_signal: string, id: string) {
        consumers.add(id);
        return () => void consumers.delete(id);
      },
      async emit() {},
    } as unknown as SignalBus;
    const client = {
      fed: {
        watch: () => ({
          run: () => Promise.reject(runError),
          stop: async () => void stopped.push("fed"),
        }),
      },
    };
    return {
      stopped,
      consumers,
      started: startCdcFeed({
        targets: [target("audit", "fed", "app")],
        stores: [app],
        client: () => client,
        engineClient: async () => undefined,
        signal: { start: async () => bus },
        run: async () => {},
      }),
    };
  }

  test("a feed that cannot start is a boot error naming the table and the code", async () => {
    const refusal = Object.assign(new Error("no lease table"), { code: "OKM1520" });
    const { started, stopped, consumers } = start(refusal);
    const message = ((await started.catch((e: Error) => e)) as Error).message;
    expect(message).toStartWith("oke boot: ");
    expect(message).toContain('table "fed"');
    expect(message).toContain("(OKM1520): no lease table");
    // Nothing is left running behind a failed boot.
    expect(stopped).toEqual(["fed"]);
    // The queue may be the caller's and stays open: no consumer of this app stays on it.
    expect([...consumers]).toEqual([]);
  });
});

describe("app boot", () => {
  test("a changed() flow on a table with no feed stops the boot, naming the table", async () => {
    const host = oke({
      name: "cdc-nofeed",
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [app],
      bindings: [
        {
          trigger: { kind: "cdc", table: "bare", store: "app" },
          flow: flow("audit.bare", { do: () => {} }),
        },
      ],
    });
    const error = await host.boot().then(
      () => undefined,
      (e: Error) => e,
    );
    try {
      expect(error?.message).toContain('changed() flow "audit.bare"');
      expect(error?.message).toContain('table "bare"');
      expect(error?.message).toContain("no change feed");
    } finally {
      await host.stop();
    }
  });
});

describe("changed() on PGlite, tenant tables", () => {
  const docs = table(
    "docs",
    { id: t.text().primaryKey(), body: t.text() },
    { watch: watch({ feed: { keep: "1d" } }) },
  );
  const notes = table(
    "notes",
    { id: t.text().primaryKey() },
    { tenancy: global("shared by every tenant"), watch: watch({ feed: { keep: "1d" } }) },
  );
  const model = schema({ tables: [...okeTables, docs, notes], tenancy });
  const db = sql("app", { schema: model });

  async function until(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 8_000;
    while (!check() && Date.now() < deadline) await Bun.sleep(10);
    expect(check()).toBe(true);
  }

  test("each handler runs inside the changed row's tenant and sees only its rows", async () => {
    resetBindings();
    const seen: { op: string; tenant: string | null; visible: string[] }[] = [];
    const onDoc = flow("docs.watch", {
      effects: { reads: ["sql:app"] },
      do: async (payload: CdcPayload, fx) => {
        // `find` with no filter: whatever the run's tenant scope lets through.
        const rows = await fx.store(db).docs.find({ limit: 50 });
        seen.push({
          op: payload.op,
          tenant: fx.tenant.id,
          visible: rows.map((row) => row.id).sort(),
        });
      },
    });
    const global_: { tenant: string | null }[] = [];
    const onNote = flow("notes.watch", {
      effects: { reads: ["sql:app"] },
      do: (_payload: CdcPayload, fx) => {
        global_.push({ tenant: fx.tenant.id });
      },
    });
    const host = oke({
      name: "cdc-pglite",
      env: "test",
      startScheduler: false,
      stores: [db],
      bindings: [
        { trigger: { kind: "cdc", table: "docs", store: "app" }, flow: onDoc as AnyFlowDef },
        { trigger: { kind: "cdc", table: "notes", store: "app" }, flow: onNote as AnyFlowDef },
      ],
    });
    const harness = await createTestApp(host, { capability: "open" });
    try {
      // A writer outside any flow: the store's own client, one tenant at a time.
      const root = host.bootResult!.store!.model("app") as unknown as {
        for(scope: { tenantId: string }): {
          docs: {
            insert(row: { id: string; body: string }): Promise<unknown>;
            delete(args: { where: { id: string } }): Promise<unknown>;
          };
        };
        notes: { insert(row: { id: string }): Promise<unknown> };
      };
      await root.for({ tenantId: "acme" }).docs.insert({ id: "a1", body: "x" });
      await until(() => seen.length === 1);
      await root.for({ tenantId: "globex" }).docs.insert({ id: "g1", body: "y" });
      await until(() => seen.length === 2);
      await root.for({ tenantId: "acme" }).docs.delete({ where: { id: "a1" } });
      await until(() => seen.length === 3);
      await root.notes.insert({ id: "n1" });
      await until(() => global_.length === 1);

      expect(seen).toEqual([
        { op: "insert", tenant: "acme", visible: ["a1"] },
        { op: "insert", tenant: "globex", visible: ["g1"] },
        { op: "delete", tenant: "acme", visible: [] },
      ]);
      expect(global_).toEqual([{ tenant: null }]);
    } finally {
      await harness.close();
    }
  }, 60_000);
});
