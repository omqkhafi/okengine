/**
 * `changed()` boot checks and the feed plumbing that needs no database: which
 * flows follow which tables, what a table without a feed or a tenant table says,
 * the ordering key, and how a refused feed start (pooler, single connection)
 * reads. The feed against real PostgreSQL is `cdc-feed.postgres.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";

import type { SignalBus } from "../drivers/signal-types.ts";
import { sql } from "../elements/store/declare.ts";
import { oke } from "./app.ts";
import { flow } from "./flow.ts";
import type { Binding } from "./on.ts";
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

  test("a tenant table is refused until tenant CDC lands", () => {
    expect(() => planCdcFeeds([target("audit", "owned", "app")], [app])).toThrow(
      /table "owned" \(store "app"\), which is a tenant table\. CDC on a tenant table is not supported yet/,
    );
    // The same table of a schema with no tenancy has no tenant.
    const flat = sql("flat", { schema: schema({ tables: [owned] }) });
    expect(planCdcFeeds([target("audit", "owned", "flat")], [flat])).toHaveLength(1);
  });

  test("every problem is listed at once", () => {
    let message = "";
    try {
      planCdcFeeds([target("a", "bare", "app"), target("b", "owned", "app")], [app]);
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
  const bus = {
    async subscribe() {
      return () => {};
    },
    async emit() {},
  } as unknown as SignalBus;

  function start(runError: unknown) {
    const stopped: string[] = [];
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

  test("OKM1936 is a boot error that names the direct or session URL", async () => {
    const refusal = Object.assign(new Error("A watch feed handler asked for its transaction"), {
      code: "OKM1936",
    });
    const { started, stopped } = start(refusal);
    const error = await started.catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toStartWith("oke boot: ");
    expect(message).toContain('table "fed"');
    expect(message).toContain("OKM1936");
    expect(message).toContain("direct or a session-mode URL");
    expect(message).toContain("not a transaction pooler");
    // Nothing is left running behind a failed boot.
    expect(stopped).toEqual(["fed"]);
  });

  test("a single-connection pool (PGlite) says what CDC needs", async () => {
    const refusal = Object.assign(
      new Error(
        "A named watch holds one connection for its lease and reads on another. This pool has 1.",
      ),
      { code: "OKM1120" },
    );
    const message = ((await start(refusal).started.catch((e: Error) => e)) as Error).message;
    expect(message).toContain('table "fed"');
    expect(message).toContain("OKM1120");
    expect(message).toContain("This pool has 1");
    expect(message).toContain("PGlite");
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
