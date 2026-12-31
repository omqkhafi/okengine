/**
 * SQL persist / hydrate for {@link ApiKeyRow} on `oke_api_keys`.
 *
 * Host path: schema `oke` on the app `store.sql()` connection
 * (`sharedSqlConn` / `DATABASE_URL`). Console attaches that same
 * {@link ApiKeyStore} — it does not own a second key table.
 */

import { requireEngineTables } from "../drivers/pg-ddl.ts";
import type { SqlConnection } from "../drivers/types.ts";
import type { ApiKeyRow } from "./tables.ts";
import { engineRef } from "../drivers/engine-schema.ts";
import { AUTH_TABLES } from "./tables.ts";
import type { ApiKeyChange, ApiKeyStore } from "./api-keys.ts";

/** Minimal SQL executor for the auth key table. */
export interface ApiKeySqlExec {
  execute(sql: string, params: readonly unknown[]): Promise<void>;
  all(sql: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

/**
 * Persist one key row to `oke_api_keys`.
 *
 * @param sql - Executor
 * @param row - Key row
 * @param table - Physical table (`oke_api_keys` or schema-qualified)
 */
export async function persistApiKeyRow(
  sql: ApiKeySqlExec,
  row: ApiKeyRow,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<void> {
  await sql.execute(
    `${insertApiKey(table)}
    ON CONFLICT(id) DO UPDATE SET
      hash = excluded.hash,
      name = excluded.name,
      scopes = excluded.scopes,
      expires_at = excluded.expires_at,
      rate_limit = excluded.rate_limit,
      ip_allowlist = excluded.ip_allowlist,
      creator_id = excluded.creator_id,
      creator_scopes = excluded.creator_scopes,
      last_used_at = excluded.last_used_at,
      -- A revocation is final: a copy read before it must not undo it.
      revoked_at = COALESCE(k.revoked_at, excluded.revoked_at),
      tenant_id = excluded.tenant_id`,
    apiKeyParams(row),
  );
}

/**
 * Write `last_used_at` for a key and read back what the table holds for it. A
 * key the table does not have yet is added.
 *
 * @param sql - Executor
 * @param row - Key row
 * @param table - Physical table
 */
export async function touchApiKeyRow(
  sql: ApiKeySqlExec,
  row: ApiKeyRow,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<Pick<ApiKeyRow, "hash" | "scopes" | "revokedAt">> {
  const [kept] = await sql.all(
    `${insertApiKey(table)}
    ON CONFLICT(id) DO UPDATE SET last_used_at = excluded.last_used_at
    RETURNING hash, scopes, revoked_at`,
    apiKeyParams(row),
  );
  if (!kept) throw new Error(`api key ${row.id}: the use was not written`);
  return {
    hash: String(kept["hash"]),
    scopes: asStringArray(kept["scopes"]),
    revokedAt: asNumberOrNull(kept["revoked_at"]),
  };
}

/** Column and SQL value of each field a change can name. */
const CHANGE_COLUMNS = {
  hash: ["hash", (v) => v],
  name: ["name", (v) => v],
  scopes: ["scopes", JSON.stringify],
  expiresAt: ["expires_at", (v) => v],
  rateLimit: ["rate_limit", (v) => (v ? JSON.stringify(v) : null)],
  ipAllowlist: ["ip_allowlist", JSON.stringify],
  revokedAt: ["revoked_at", (v) => v],
} satisfies Record<keyof ApiKeyChange, readonly [string, (value: unknown) => unknown]>;

/**
 * Write the named columns of one key that is not revoked.
 *
 * @param sql - Executor
 * @param id - Key id
 * @param change - Fields to write
 * @param table - Physical table
 * @returns The row the table then holds, or `null` when no live key has this id
 */
export async function patchApiKeyRow(
  sql: ApiKeySqlExec,
  id: string,
  change: ApiKeyChange,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<ApiKeyRow | null> {
  const columns: string[] = [];
  const params: unknown[] = [];
  for (const [field, value] of Object.entries(change)) {
    const [column, encode] = CHANGE_COLUMNS[field as keyof ApiKeyChange];
    columns.push(`${column} = ?`);
    params.push(encode(value));
  }
  const where = "WHERE id = ? AND revoked_at IS NULL";
  const [raw] = await sql.all(
    columns.length === 0
      ? `SELECT * FROM ${table} ${where}`
      : `UPDATE ${table} SET ${columns.join(", ")} ${where} RETURNING *`,
    [...params, id],
  );
  return raw ? rowFromSql(raw) : null;
}

const insertApiKey = (table: string): string =>
  `INSERT INTO ${table} AS k (
      id, plane, hash, name, scopes, expires_at, rate_limit, ip_allowlist,
      creator_id, creator_scopes, created_at, last_used_at, revoked_at, tenant_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function apiKeyParams(row: ApiKeyRow): unknown[] {
  return [
    row.id,
    row.plane,
    row.hash,
    row.name,
    JSON.stringify(row.scopes),
    row.expiresAt,
    row.rateLimit ? JSON.stringify(row.rateLimit) : null,
    JSON.stringify(row.ipAllowlist),
    row.creatorId,
    JSON.stringify(row.creatorScopes),
    row.createdAt,
    row.lastUsedAt,
    row.revokedAt,
    row.tenantId ?? null,
  ];
}

/**
 * Load every key row from `oke_api_keys` into a store.
 *
 * @param sql - Executor
 * @param store - Destination store
 * @param table - Physical table
 */
export async function hydrateApiKeyStore(
  sql: ApiKeySqlExec,
  store: ApiKeyStore,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<void> {
  const rows = await sql.all(`SELECT * FROM ${table}`);
  for (const raw of rows) {
    const row = rowFromSql(raw);
    if (row) store.keys.set(row.id, row);
  }
}

/**
 * Bind write-through persist on a store.
 *
 * @param store - Key store
 * @param sql - Executor
 * @param table - Physical table
 */
export function bindApiKeySqlPersist(
  store: ApiKeyStore,
  sql: ApiKeySqlExec,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): void {
  store.persist = (row) => persistApiKeyRow(sql, row, table);
  store.patch = (id, change) => patchApiKeyRow(sql, id, change, table);
  store.touch = (row) => touchApiKeyRow(sql, row, table);
  store.reload = () => hydrateApiKeyStore(sql, store, table);
}

/** Runtime that can open the app's shared primary SQL connection. */
export interface HostApiKeySqlRuntime {
  primarySql(): Promise<SqlConnection | undefined>;
}

/**
 * Adapt a driver connection to {@link ApiKeySqlExec}.
 *
 * @param conn - Shared `store.sql()` connection
 */
export function apiKeySqlExec(conn: SqlConnection): ApiKeySqlExec {
  return {
    execute: async (sql, params) => {
      await conn.exec(sql, params);
    },
    all: async (sql, params) => conn.query(sql, params),
  };
}

/**
 * Check public `oke_api_keys` exists (`okeAuthTables`, made by the migration role).
 *
 * @param conn - Shared SQL connection
 * @param table - Physical table
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when the table is missing
 */
export async function requireApiKeyTable(
  conn: SqlConnection,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<void> {
  await requireEngineTables(conn, "the API key store", [table]);
}

/**
 * Hydrate and write-through-persist a host {@link ApiKeyStore} on `conn`.
 *
 * Leaves an already-bound `persist` hook in place (injected test stores).
 *
 * @param conn - App SQL connection (`sharedSqlConn`)
 * @param store - `gate.auth.apiKeyStore`
 * @param table - Physical table (`oke.oke_api_keys`)
 */
export async function bindHostApiKeySql(
  conn: SqlConnection,
  store: ApiKeyStore,
  table: string = engineRef(AUTH_TABLES.apiKeys),
): Promise<void> {
  await requireApiKeyTable(conn, table);
  const exec = apiKeySqlExec(conn);
  await hydrateApiKeyStore(exec, store, table);
  if (!store.persist) bindApiKeySqlPersist(store, exec, table);
}

/**
 * Bind host key persist through {@link HostApiKeySqlRuntime.primarySql}.
 *
 * No-ops when the store runtime has no SQL driver (in-memory-only apps).
 *
 * @param runtime - Booted `store` element
 * @param store - `gate.auth.apiKeyStore`
 */
export async function bindHostApiKeySqlFromStore(
  runtime: HostApiKeySqlRuntime,
  store: ApiKeyStore,
): Promise<void> {
  const conn = await runtime.primarySql();
  if (!conn) return;
  await bindHostApiKeySql(conn, store);
}

function rowFromSql(raw: Record<string, unknown>): ApiKeyRow | null {
  const id = asString(raw.id ?? raw.ID);
  const plane = raw.plane === "operator" ? "operator" : "user";
  const hash = asString(raw.hash);
  const name = asString(raw.name);
  const creatorId = asString(raw.creator_id ?? raw.creatorId);
  if (!id || !hash || !name || !creatorId) return null;
  return {
    id,
    plane,
    hash,
    name,
    scopes: asStringArray(raw.scopes),
    expiresAt: asNumberOrNull(raw.expires_at ?? raw.expiresAt),
    rateLimit: asRateLimit(raw.rate_limit ?? raw.rateLimit),
    ipAllowlist: asStringArray(raw.ip_allowlist ?? raw.ipAllowlist),
    creatorId,
    creatorScopes: asStringArray(raw.creator_scopes ?? raw.creatorScopes),
    createdAt: asNumberOrNull(raw.created_at ?? raw.createdAt) ?? 0,
    lastUsedAt: asNumberOrNull(raw.last_used_at ?? raw.lastUsedAt),
    revokedAt: asNumberOrNull(raw.revoked_at ?? raw.revokedAt),
    ...(asString(raw.tenant_id ?? raw.tenantId) !== null
      ? { tenantId: asString(raw.tenant_id ?? raw.tenantId) }
      : {}),
  };
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string" && value.length > 0) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return [];
    }
  }
  return [];
}

function asRateLimit(value: unknown): { max: number; per: string } | null {
  const parsed: unknown =
    typeof value === "string" && value.length > 0
      ? (() => {
          try {
            return JSON.parse(value) as unknown;
          } catch {
            return null;
          }
        })()
      : value;
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as { max?: unknown; per?: unknown };
  if (typeof rec.max === "number" && typeof rec.per === "string") {
    return { max: rec.max, per: rec.per };
  }
  return null;
}
