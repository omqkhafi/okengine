/** `pgliteWithEngineTables`: a copy of a migrated database, with no DDL left to run. */
import { describe, expect, test } from "bun:test";

import { engineRef } from "../drivers/engine-schema.ts";
import { requireEngineTables } from "../drivers/pg-ddl.ts";
import { okeTables } from "./index.ts";
import { pgliteWithEngineTables } from "./test-helpers.ts";

describe("pgliteWithEngineTables", () => {
  test("has every engine table, and a second copy is separate", async () => {
    const a = await pgliteWithEngineTables();
    const b = await pgliteWithEngineTables();
    try {
      await requireEngineTables(
        a.conn,
        "the test",
        okeTables.map((table) => engineRef(table.name)),
      );
      await a.conn.exec(
        `INSERT INTO oke.oke_kv (namespace, key, value, updated_at) VALUES ('n', 'k', '1', 0)`,
      );
      expect(await b.conn.query(`SELECT 1 FROM oke.oke_kv`)).toHaveLength(0);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
