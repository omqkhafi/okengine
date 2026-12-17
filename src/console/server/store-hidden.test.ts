/**
 * The Console's raw table browse shows what `find` returns: columns an OKModel
 * schema marks `.hidden()` are dropped, so a secret never reaches the page.
 */
import { describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";

import { store } from "../../elements/store/declare.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import { createStoreRuntime } from "../../elements/store/runtime.ts";
import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { queryStore } from "./store.ts";

const users = table("users", {
  id: t.identity(),
  email: t.text(),
  passwordHash: t.text().hidden(),
});
const db = store.sql("db", { schema: schema({ tables: [users] }) });

describe("Console store browse and hidden columns", () => {
  test("hiddenColumns names the SQL columns of a hidden field", async () => {
    const runtime = createStoreRuntime({
      drivers: { ...memoryDrivers, sql: pgliteDriver },
      sqlUrl: "memory://",
    });
    runtime.register(db);
    const hidden = await runtime.hiddenColumns("sql:db", "users");
    expect([...hidden]).toEqual(["passwordHash"]);
    expect([...(await runtime.hiddenColumns("sql:db", "other"))]).toEqual([]);
    await runtime.close();
  });

  test("a raw browse drops them from every row", async () => {
    const runtime = {
      async openRef() {
        return {
          driverId: "pglite",
          routedRole: "primary",
          raw: async () => [{ id: 1, email: "a@b.c", passwordHash: "secret" }],
        };
      },
      async hiddenColumns() {
        return new Set(["passwordHash"]);
      },
    } as unknown as StoreRuntime;
    const result = await queryStore(runtime, null, { ref: "sql:db", child: "users" });
    expect(result.rows).toEqual([{ id: 1, email: "a@b.c" }]);
  });
});
