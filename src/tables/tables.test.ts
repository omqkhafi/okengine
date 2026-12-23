import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { okeAuthTables, okeConsoleTables, okeTables, okeVaultTables } from "./index.ts";
import { openOkeTestModel, pgliteWithEngineTables } from "./test-helpers.ts";
import { installOkeRlsHelpers } from "../drivers/pg-rls.ts";

const names = (tables: readonly { readonly name: string }[]) => tables.map((t) => t.name);

describe("okengine/tables", () => {
  test("groups hold the engine tables", () => {
    expect(okeTables).toHaveLength(20);
    expect(names(okeAuthTables)).toEqual(["oke_api_keys", "oke_identities", "oke_credentials"]);
    expect(names(okeVaultTables)).toEqual([
      "oke_vault_secrets",
      "oke_vault_keys",
      "oke_vault_audit",
      "oke_vault_master",
      "oke_vault_status",
    ]);
    expect(okeConsoleTables).toHaveLength(6);
  });

  test("table names are unique across every group", () => {
    const all = names([...okeTables, ...okeAuthTables, ...okeVaultTables, ...okeConsoleTables]);
    expect(new Set(all).size).toBe(all.length);
  });

  test("the helper install's blanket grant leaves the vault tables closed to oke_app", async () => {
    const database = await pgliteWithEngineTables({ vault: true });
    try {
      await installOkeRlsHelpers((sql) => database.conn.exec(sql));
      const rows = await database.conn.query(
        `SELECT relname FROM pg_class
         WHERE relkind = 'r' AND relname LIKE 'oke_vault_%'
           AND has_table_privilege('oke_app', oid, 'select,insert,update,delete')`,
      );
      expect(rows).toEqual([]);
    } finally {
      await database.close();
    }
  }, 15_000);

  describe("on PGlite", () => {
    let harness: Awaited<ReturnType<typeof openOkeTestModel>>;
    beforeAll(async () => {
      harness = await openOkeTestModel({ auth: true, vault: true });
    }, 30_000);
    afterAll(async () => {
      await harness.close();
    });

    test("every engine table is global: reads need no tenant scope", async () => {
      for (const table of [...okeTables, ...okeAuthTables, ...okeVaultTables]) {
        const handle = (
          harness.db as unknown as Record<string, { find(o: object): Promise<unknown[]> }>
        )[table.name];
        expect(await handle?.find({ limit: 1 })).toEqual([]);
      }
    });

    test("kv keeps its composite key and jsonb value", async () => {
      const kv = harness.db.unscoped("test").table("oke_kv");
      await kv.insert({ namespace: "n", key: "k", value: { a: 1 }, updatedAt: 5 });
      const [row] = await kv.find({ where: { namespace: "n" }, limit: 1 });
      expect(row).toEqual({
        namespace: "n",
        key: "k",
        value: { a: 1 },
        expiresAt: null,
        updatedAt: 5,
      });
    });
  });
});
