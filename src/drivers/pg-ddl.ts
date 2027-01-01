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

/** Fixed int4 advisory-lock keys. */
export const PG_DDL_LOCK = {
  horizontalWrites: 724061,
} as const;

/**
 * Take the relation lock. Must run on the same transaction as the `CREATE`.
 * Only the horizontal test child uses it, for its scratch table.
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
  const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
  try {
    const rows = await sql.query(`SELECT to_regclass(${quoted(name)}) AS found`);
    return rows[0]?.found !== null && rows[0]?.found !== undefined;
  } catch (error) {
    // `to_regclass` refuses a role with no `USAGE` on the schema, table there or not.
    // A role nothing was granted to because no table was ever made is a missing table.
    const [schema, table] = name.split(".");
    if (schema === undefined || table === undefined) throw error;
    const rows = await sql
      .query(
        "SELECT 1 AS found FROM pg_catalog.pg_class c " +
          "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace " +
          `WHERE n.nspname = ${quoted(schema)} AND c.relname = ${quoted(table)}`,
      )
      .then(
        (found) => found,
        () => {
          throw error;
        },
      );
    if (rows.length === 0) return false;
    throw error;
  }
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
