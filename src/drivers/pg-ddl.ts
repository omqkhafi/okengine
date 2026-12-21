/**
 * The runtime runs no DDL.
 *
 * Every engine table is declared in `okeTables` (`okengine/tables`) and made by the
 * migration role (`oke_migrate`). The runtime logs in as `oke_app`, which has no
 * `CREATE`, so a driver that needs a table checks that it is there and, when it is
 * not, stops with `OKE1115` (`STORE_ENGINE_TABLES_MISSING`) naming the migration.
 */
import { throwOke } from "../kernel/errors.ts";

/** Minimal query surface the checks need. */
interface RegclassQuery {
  query(statement: string): PromiseLike<ReadonlyArray<Record<string, unknown>>>;
}

/** Fixed int4 advisory-lock keys: the horizontal test child's scratch table and the RLS helper install. */
export const PG_DDL_LOCK = {
  horizontalWrites: 724061,
  rlsHelpers: 724080,
} as const;

/**
 * Take the relation lock. Must run on the same transaction as the `CREATE`.
 * Used only for the opt-in domain `ensure` policy on an app's own tables, never for engine tables.
 *
 * @param sql - Transaction SQL
 * @param key - Advisory lock key
 */
export async function lockRelation(
  sql: { exec(statement: string): Promise<unknown> },
  key: number,
): Promise<void> {
  await sql.exec(`SELECT pg_advisory_xact_lock(${key})`);
}

/**
 * Run one `CREATE` on an app domain table. `23505`, `42P07`, and a concurrent catalog
 * update mean another session won. Never used for engine tables.
 *
 * @param sql - SQL surface with no transaction helper
 * @param statement - `CREATE TABLE` or `CREATE INDEX`
 */
export async function execIfNotExists(
  sql: { exec(statement: string): Promise<unknown> },
  statement: string,
): Promise<void> {
  try {
    await sql.exec(statement);
  } catch (err) {
    if (!isDuplicateRelation(err)) throw err;
  }
}

const DUPLICATE_RELATION = new Set(["23505", "42P07"]);

/**
 * True when Postgres reports a relation that already exists.
 *
 * @param err - Thrown driver error
 */
export function isDuplicateRelation(err: unknown): boolean {
  if (codesOf(err).some((code) => DUPLICATE_RELATION.has(code))) return true;
  return messagesOf(err).some((message) => message.includes("tuple concurrently updated"));
}

/**
 * True when a table named `name` is in the search path (or `schema.name` exists).
 *
 * @param sql - Query runner
 * @param name - Table name, optionally schema-qualified
 */
export async function tableExists(sql: RegclassQuery, name: string): Promise<boolean> {
  const rows = await sql.query(`SELECT to_regclass('${name.replaceAll("'", "''")}') AS found`);
  return rows[0]?.found !== null && rows[0]?.found !== undefined;
}

/**
 * Stop with `OKE1115` unless every named engine table exists. This is the whole of the
 * runtime's schema work: it reads the catalog and never writes.
 *
 * @param sql - Query runner
 * @param what - What needs the tables, for the message ("the postgres journal")
 * @param tables - Table names, optionally schema-qualified
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) listing the missing tables
 */
export async function requireEngineTables(
  sql: RegclassQuery,
  what: string,
  tables: readonly string[],
): Promise<void> {
  const missing: string[] = [];
  for (const table of tables) {
    if (!(await tableExists(sql, table))) missing.push(table);
  }
  if (missing.length === 0) return;
  throwOke("STORE_ENGINE_TABLES_MISSING", { what, tables: missing.join(", ") });
}

function codesOf(err: unknown, depth = 0): string[] {
  if (depth > 4 || err === null || typeof err !== "object") return [];
  const row = err as { code?: unknown; errno?: unknown; cause?: unknown; message?: unknown };
  const found: string[] = [];
  if (typeof row.code === "string") found.push(row.code);
  if (typeof row.errno === "string") found.push(row.errno);
  if (typeof row.errno === "number") found.push(String(row.errno));
  if (typeof row.message === "string") {
    const match = /\b(23505|42P07)\b/.exec(row.message);
    if (match?.[1]) found.push(match[1]);
  }
  if (row.cause !== undefined && row.cause !== err) found.push(...codesOf(row.cause, depth + 1));
  return found;
}

function messagesOf(err: unknown, depth = 0): string[] {
  if (depth > 4 || err === null || typeof err !== "object") return [];
  const row = err as { message?: unknown; cause?: unknown };
  const found: string[] = [];
  if (typeof row.message === "string") found.push(row.message);
  if (row.cause !== undefined && row.cause !== err) found.push(...messagesOf(row.cause, depth + 1));
  return found;
}
