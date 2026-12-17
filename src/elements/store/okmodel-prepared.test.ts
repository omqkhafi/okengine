/**
 * `db.prepared`: which OKModel clients open with named statements.
 *
 * No database: the adapter `connect` is a stub that records its options.
 */
import { describe, expect, test } from "bun:test";
import {
  assertDbPrepared,
  defineConfig,
  resolveDbPrepared,
  type DbDriverId,
  type DbPrepared,
} from "../../config/index.ts";
import { createModelLifecycle, type ModelConnect, type ModelTarget } from "./okmodel.ts";

const schemaStub = {
  catalog: {},
  model: {},
  tables: [],
  types: "inferred",
} as ModelTarget["schema"];

/** The options `connect` receives for one target. */
async function connectOptions(
  adapter: DbDriverId,
  target: Partial<ModelTarget>,
): Promise<Record<string, unknown>> {
  let seen: Record<string, unknown> | undefined;
  const connect: ModelConnect = (_url, options) => {
    seen = options;
    return { connected: Promise.resolve(), close: async () => {} };
  };
  const lifecycle = createModelLifecycle(
    adapter,
    () => [{ name: "app", schema: schemaStub, url: "postgres://x/y", ...target }],
    async () => connect,
  );
  await lifecycle.start();
  await lifecycle.stop();
  return seen ?? {};
}

describe("resolveDbPrepared", () => {
  const cases: Array<[DbPrepared | undefined, DbDriverId, boolean, DbPrepared]> = [
    [undefined, "bun", true, "named"],
    [undefined, "bun", false, "unnamed"],
    [undefined, "postgresjs", true, "unnamed"],
    [undefined, "pg", true, "unnamed"],
    [undefined, "neon", true, "unnamed"],
    [undefined, "pglite", true, "unnamed"],
    ["unnamed", "bun", true, "unnamed"],
    ["named", "bun", false, "named"],
  ];
  for (const [value, adapter, engine, expected] of cases) {
    test(`${String(value)} on ${adapter}${engine ? " engine" : " app"} store is ${expected}`, () => {
      expect(resolveDbPrepared(value, adapter, engine)).toBe(expected);
    });
  }
});

describe("the client options follow the resolved value", () => {
  test("named on bun hands the adapter the named feature", async () => {
    const options = await connectOptions("bun", { prepared: "named" });
    expect((options.prepared as { "~feature": string })["~feature"]).toBe("named");
  });
  test("unnamed, and an absent value, hand it nothing", async () => {
    expect((await connectOptions("bun", { prepared: "unnamed" })).prepared).toBeUndefined();
    expect((await connectOptions("bun", {})).prepared).toBeUndefined();
  });
  test("the engine flag alone no longer turns named statements on", async () => {
    expect((await connectOptions("bun", { engine: true })).prepared).toBeUndefined();
  });
  for (const adapter of ["postgresjs", "pg", "neon", "pglite"] as const) {
    test(`named on ${adapter} is refused before a connection opens`, async () => {
      let opened = false;
      const lifecycle = createModelLifecycle(
        adapter,
        () => [{ name: "app", schema: schemaStub, url: "postgres://x/y", prepared: "named" }],
        async () => () => {
          opened = true;
          return { connected: Promise.resolve(), close: async () => {} };
        },
      );
      await expect(lifecycle.start()).rejects.toThrow(
        /db\.prepared "named" needs db\.driver "bun"/,
      );
      expect(opened).toBe(false);
    });
  }
});

describe("config load", () => {
  test("named with the default or the bun adapter loads", () => {
    expect(defineConfig({ db: { prepared: "named" } }).db?.prepared).toBe("named");
    expect(defineConfig({ db: { driver: "bun", prepared: "named" } }).db?.prepared).toBe("named");
    expect(defineConfig({ db: { driver: "pg", prepared: "unnamed" } }).db?.prepared).toBe(
      "unnamed",
    );
  });
  for (const driver of ["postgresjs", "pg", "neon", "pglite"] as const) {
    test(`named on ${driver} is refused, and the message says why`, () => {
      expect(() => defineConfig({ db: { driver, prepared: "named" } })).toThrow(
        /name every parameterised statement with no cap and no pooler fallback/,
      );
    });
  }
  test("an unknown value is refused", () => {
    expect(() => assertDbPrepared("always", "bun")).toThrow(/must be "named" or "unnamed"/);
  });
});
