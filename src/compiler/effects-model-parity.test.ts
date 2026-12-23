/**
 * The compiler's inferred effects and the run-time guard agree.
 *
 * Every fixture of `effects-model.fixtures.ts` is inferred, then the same source
 * runs on a real OKModel client with the inferred set as its capability token:
 *
 *   1. it is never refused: what inference said is enough;
 *   2. what the guard saw (the ledger) equals what inference said, ref for ref;
 *   3. take any one inferred effect away and the run is refused: nothing
 *      inferred is spare.
 *
 * A failure here means `callKinds` and the inference rules drifted, not that a
 * fixture is wrong.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fragment, raw, schema, table, t, trusted } from "okmodel/pg";
import { open } from "okmodel/pg/pglite";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import { store } from "../elements/store/declare.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { OkeError } from "../kernel/errors.ts";
import { createFxContext, type Fx } from "../kernel/fx.ts";
import type { Effects } from "../manifest/types.ts";
import { okeTables } from "../tables/index.ts";
import { infer, PATTERNS, type InferredSet, type Pattern } from "./effects-model.fixtures.ts";

const tasks = table("tasks", {
  id: t.identity(),
  title: t.text().default(""),
  done: t.boolean().default(false),
});
const projects = table(
  "projects",
  { id: t.identity(), name: t.text().default("") },
  { tenancy: global("shared") },
);
const appSchema = schema({
  tables: [...okeTables, tasks, projects],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});
const otherSchema = schema({
  tables: [tasks],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});
const db = store.sql("db", { schema: appSchema });
const other = store.sql("other", { schema: otherSchema });

let harness: { readonly db: object; close(): Promise<void> };
let runtime: StoreRuntime;

beforeAll(async () => {
  harness = await testing(await open(), { schema: appSchema });
  const root = new Proxy(harness.db, {
    get(target, key) {
      return key === "close" ? async () => {} : Reflect.get(target, key);
    },
  });
  const connect: ModelConnect = () => root;
  runtime = createStoreRuntime({
    drivers: {
      sql: pgliteDriver,
      kv: memoryDrivers.kv,
      files: memoryDrivers.files,
      index: memoryDrivers.index,
    },
    sqlUrl: "memory://",
    modelConnect: async () => connect,
  });
  runtime.register(db);
  runtime.register(other);
  await runtime.startModels();
}, 30_000);

afterAll(async () => {
  await runtime.close();
  await harness.close();
});

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** The fixture as a function of the names its source uses. */
function compile(pattern: Pattern): (fx: Fx) => Promise<unknown> {
  const source = transpiler.transformSync(
    `export default async function (fx, db, other, raw, trusted, fragment) { ${pattern.extra ?? ""} ${pattern.body} }`,
  );
  const body = source.replace("export default", "return");
  const make = new Function(body) as () => (...args: unknown[]) => Promise<unknown>;
  const run = make();
  return (fx) => run(fx, db, other, raw, trusted, fragment);
}

/** Run `pattern` with `token` as the flow's effects; return what the guard saw. */
async function runWith(
  pattern: Pattern,
  token: InferredSet,
): Promise<{ seen: Set<string>; error: unknown }> {
  const context = createFxContext({
    flow: "m.run",
    effects: token as Effects,
    storeRuntime: runtime,
    tenantEnabled: true,
    tenant: { id: "parity" },
    // `trusted()` is refused under a user Principal (OKE1852), at run time too.
    ...(pattern.plane === "operator" ? { operator: { id: "op-parity" } } : {}),
  });
  let error: unknown;
  try {
    await compile(pattern)(context.fx);
  } catch (caught) {
    error = caught;
  }
  const seen = new Set(context.ledger.entries.map((e) => `${e.kind} ${e.resource}`));
  return { seen, error };
}

const refused = (error: unknown): boolean =>
  error instanceof OkeError && [1001, 1002, 1111].includes(error.code);

describe("inference and the guard agree", () => {
  for (const pattern of PATTERNS.filter((p) => p.staticOnly !== true)) {
    describe(pattern.name, () => {
      test("the inferred set runs without a refusal, and is what the guard saw", async () => {
        const { effects } = await infer(pattern.body, pattern.extra, pattern.plane);
        const { seen, error } = await runWith(pattern, effects);
        expect(refused(error)).toBe(false);
        const inferred = new Set([
          ...(effects.reads ?? []).map((r) => `read ${r}`),
          ...(effects.writes ?? []).map((r) => `write ${r}`),
        ]);
        expect([...seen].sort()).toEqual([...inferred].sort());
      });

      test("without any one inferred effect the run is refused", async () => {
        const { effects } = await infer(pattern.body, pattern.extra, pattern.plane);
        const refs = [
          ...(effects.reads ?? []).map((ref) => ({ kind: "reads" as const, ref })),
          ...(effects.writes ?? []).map((ref) => ({ kind: "writes" as const, ref })),
        ];
        for (const drop of refs) {
          const token: InferredSet = {
            ...(effects.reads ? { reads: [...effects.reads] } : {}),
            ...(effects.writes ? { writes: [...effects.writes] } : {}),
          };
          token[drop.kind] = (token[drop.kind] ?? []).filter((r) => r !== drop.ref);
          // A store-level ref left in the token covers the table: nothing to drop.
          const covered = (token[drop.kind] ?? []).some((r) => r === "sql:db" || r === "sql:other");
          if (covered && drop.ref !== "sql:db") continue;
          const { error } = await runWith(pattern, token);
          expect(refused(error), `dropping ${drop.kind} ${drop.ref}`).toBe(true);
        }
      });
    });
  }
});

describe("a call inference cannot place still runs under its broad effect", () => {
  const broad: Pattern[] = [
    {
      name: "computed table key",
      body: `const name = "tasks"; await fx.store(db)[name].find({ limit: 1 });`,
    },
    {
      name: "client passed to a helper inference cannot resolve",
      extra: `const helper = { run: async (s) => s.tasks.find({ limit: 1 }) };`,
      body: `await helper.run(fx.store(db));`,
    },
  ];
  for (const pattern of broad) {
    test(pattern.name, async () => {
      const { effects, warnings } = await infer(pattern.body, pattern.extra, pattern.plane);
      expect(effects).toEqual({ reads: ["sql:db"], writes: ["sql:db"] });
      expect(warnings).toHaveLength(1);
      const { error, seen } = await runWith(pattern, effects);
      expect(refused(error)).toBe(false);
      expect([...seen]).toEqual(["read sql:db"]);
    });
  }
});
