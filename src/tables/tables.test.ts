import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  okeAuthTables,
  okeConsoleTables,
  okeOauthTables,
  okeTables,
  okeVaultTables,
} from "./index.ts";
import { openOkeTestModel } from "./test-helpers.ts";

const names = (tables: readonly { readonly name: string }[]) => tables.map((t) => t.name);

describe("okengine/tables", () => {
  test("groups hold the engine tables", () => {
    expect(okeTables).toHaveLength(17);
    expect(names(okeAuthTables)).toEqual([
      "oke_api_keys",
      "oke_identities",
      "oke_credentials",
      "oke_sessions",
      "oke_refresh_tokens",
      "oke_verifications",
      "oke_two_factor",
      "oke_passkeys",
    ]);
    expect(names(okeOauthTables)).toEqual([
      "oke_oauth_signing_keys",
      "oke_oauth_auth_codes",
      "oke_oauth_access_tokens",
      "oke_oauth_refresh_tokens",
      "oke_oauth_consents",
    ]);
    expect(names(okeVaultTables)).toEqual([
      "oke_vault_secrets",
      "oke_vault_keys",
      "oke_vault_audit",
      "oke_vault_master",
      "oke_vault_status",
    ]);
    expect(okeConsoleTables).toHaveLength(5);
  });

  test("table names are unique across every group", () => {
    const all = names([
      ...okeTables,
      ...okeAuthTables,
      ...okeOauthTables,
      ...okeVaultTables,
      ...okeConsoleTables,
    ]);
    expect(new Set(all).size).toBe(all.length);
  });

  describe("on PGlite", () => {
    let harness: Awaited<ReturnType<typeof openOkeTestModel>>;
    beforeAll(async () => {
      harness = await openOkeTestModel({ auth: true, oauth: true, vault: true });
    }, 30_000);
    afterAll(async () => {
      await harness.close();
    });

    test("every engine table is global: reads need no tenant scope", async () => {
      for (const table of [...okeTables, ...okeAuthTables, ...okeOauthTables, ...okeVaultTables]) {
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
