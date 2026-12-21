/**
 * `createTestApp` with an OKModel store takes the Manifest's table facts from
 * the schema value it already holds: no child process, no facts file, and one
 * `describe()` per schema however many apps are created.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { oke } from "../kernel/app.ts";
import { resetFlowSeq } from "../kernel/flow.ts";
import { resetBindings } from "../kernel/on.ts";
import { store } from "../elements/store.ts";
import { resetStores } from "../elements/store/declare.ts";
import { inProcessDescribeCount } from "../schema-facts/describe.ts";
import { createTestApp } from "./create-test-app.ts";

const fixtureRoot = new URL("../compiler/fixtures/okmodel-app", import.meta.url).pathname;

const widgets = table("widgets", { id: t.identity(), label: t.text() });
const modelSchema = schema({
  tables: [widgets],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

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

describe("createTestApp — OKModel store", () => {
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
