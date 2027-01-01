import { describe, expect, test } from "bun:test";
import { connectPostgres } from "../drivers/postgres.ts";
import {
  applyEngineTables,
  isolatedPostgres,
  pgliteWithEngineTables,
} from "../tables/test-helpers.ts";
import {
  authenticateApiKey,
  createApiKey,
  createApiKeyStore,
  revokeApiKey,
  rotateApiKey,
} from "./api-keys.ts";
import {
  bindApiKeySqlPersist,
  bindHostApiKeySql,
  hydrateApiKeyStore,
  type ApiKeySqlExec,
} from "./api-key-sql.ts";

describe("api-key SQL persist", () => {
  test("hydrate + persist round-trip", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const sql: ApiKeySqlExec = {
      async execute(_q, params) {
        const id = String(params[0]);
        rows.set(id, {
          id,
          plane: params[1],
          hash: params[2],
          name: params[3],
          scopes: params[4],
          expires_at: params[5],
          rate_limit: params[6],
          ip_allowlist: params[7],
          creator_id: params[8],
          creator_scopes: params[9],
          created_at: params[10],
          last_used_at: params[11],
          revoked_at: params[12],
        });
      },
      async all() {
        return [...rows.values()];
      },
    };
    const store = createApiKeyStore();
    bindApiKeySqlPersist(store, sql);
    const created = await createApiKey(store, {
      plane: "user",
      name: "sql",
      scopes: ["member"],
      creatorId: "u1",
      creatorScopes: ["member"],
      id: "key_sql",
    });
    const other = createApiKeyStore();
    await hydrateApiKeyStore(sql, other);
    expect(other.keys.get("key_sql")?.name).toBe("sql");
    expect(other.keys.get("key_sql")?.creatorId).toBe("u1");
    expect(other.keys.get("key_sql")?.hash).toBe(created.row.hash);
  });

  test("authenticate reloads an oke_ secret missing from memory", async () => {
    const rows = new Map<string, Record<string, unknown>>();
    const sql: ApiKeySqlExec = {
      async execute(_q, params) {
        const id = String(params[0]);
        rows.set(id, {
          id,
          plane: params[1],
          hash: params[2],
          name: params[3],
          scopes: params[4],
          expires_at: params[5],
          rate_limit: params[6],
          ip_allowlist: params[7],
          creator_id: params[8],
          creator_scopes: params[9],
          created_at: params[10],
          last_used_at: params[11],
          revoked_at: params[12],
        });
      },
      async all() {
        return [...rows.values()];
      },
    };
    const writer = createApiKeyStore({ pepper: "shared" });
    bindApiKeySqlPersist(writer, sql);
    const created = await createApiKey(writer, {
      plane: "user",
      name: "Auth Test",
      scopes: ["member"],
      creatorId: "user_admin",
      creatorScopes: ["member"],
      id: "key_live",
    });
    const reader = createApiKeyStore({ pepper: "shared" });
    bindApiKeySqlPersist(reader, sql);
    expect(reader.keys.size).toBe(0);
    const row = await authenticateApiKey(reader, created.secret);
    expect(row?.id).toBe("key_live");
    expect(reader.keys.has("key_live")).toBe(true);
  });
});

/** A key table a migration made, opened by two app instances. */
async function twoInstances(driver: "pglite" | "postgres") {
  if (driver === "pglite") {
    const one = await pgliteWithEngineTables({ auth: true });
    return { first: one.conn, second: one.conn, close: () => one.close() };
  }
  const own = server!;
  const tables = await applyEngineTables(own.url, { auth: true });
  const first = await connectPostgres({ url: own.url });
  const second = await connectPostgres({ url: own.url });
  return {
    first,
    second,
    close: async () => {
      await first.close();
      await second.close();
      await tables.close();
    },
  };
}

const server = await isolatedPostgres();
const DRIVERS =
  server === undefined ? (["pglite"] as const) : (["pglite", "postgres"] as const);

describe.each(DRIVERS)("what a revoke and a rotate do to a key (%s)", (driver) => {
  test("another instance refuses the old secret on its next call, with no cache delay", async () => {
    const database = await twoInstances(driver);
    const now = () => 1_000_000; // The clock never moves: nothing here waits for a cache.
    const here = createApiKeyStore({ pepper: "shared" });
    const there = createApiKeyStore({ pepper: "shared" });
    await bindHostApiKeySql(database.first, here);
    await bindHostApiKeySql(database.second, there);
    const made = await createApiKey(here, {
      plane: "user",
      name: "ci",
      scopes: ["member"],
      creatorId: "user_admin",
      creatorScopes: ["member"],
      now,
    });
    expect(await authenticateApiKey(there, made.secret, now)).not.toBeNull();

    const rotated = await rotateApiKey(here, made.row.id, { now });
    expect(await authenticateApiKey(there, made.secret, now)).toBeNull();
    expect(await authenticateApiKey(there, rotated!.secret, now)).not.toBeNull();

    await revokeApiKey(here, made.row.id, now);
    expect(await authenticateApiKey(there, rotated!.secret, now)).toBeNull();
    await database.close();
  });
});
