/**
 * The Console's own reads of PostgreSQL's catalogs and statistics.
 *
 * Every text is a constant of this file, picked by name: no caller can pass SQL, and nothing
 * an operator typed reaches this login except as a bound parameter. Each read is one
 * `READ ONLY` transaction on the app login, which owns the statements
 * `pg_stat_statements` shows; the viewer login would read `<insufficient privilege>`.
 */

import { CONSOLE_SCHEMA, ENGINE_SCHEMA } from "../../drivers/engine-schema.ts";
import type { SqlConnection, SqlRow } from "../../drivers/types.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";

const SYSTEM = `('pg_catalog', 'information_schema')`;
/** The engine's schemas sort after the app's. */
const ENGINE = `('${ENGINE_SCHEMA}', '${CONSOLE_SCHEMA}')`;

/** `?` is the row limit, or the statement to advise on. */
const TEXTS = {
  tableRls: `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls,
  (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM}`,

  index: `SELECT indexname AS name, schemaname AS schema, tablename AS "table", indexdef AS def
FROM pg_indexes
WHERE schemaname NOT IN ${SYSTEM}
ORDER BY (schemaname IN ${ENGINE}), schemaname, tablename, indexname
LIMIT ?`,

  function: `SELECT p.proname AS name, n.nspname AS schema,
  pg_get_function_identity_arguments(p.oid) AS args, l.lanname AS language
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN pg_language l ON l.oid = p.prolang
WHERE n.nspname NOT IN ${SYSTEM}
ORDER BY 1, 2, 3
LIMIT ?`,

  trigger: `SELECT t.tgname AS name, n.nspname AS schema, c.relname AS "table",
  p.proname AS function, t.tgenabled <> 'D' AS enabled
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE NOT t.tgisinternal AND n.nspname NOT IN ${SYSTEM}
ORDER BY (n.nspname IN ${ENGINE}), n.nspname, c.relname, t.tgname
LIMIT ?`,

  extension: `SELECT name, default_version, comment, installed_version
FROM pg_available_extensions
ORDER BY name
LIMIT ?`,

  policy: `SELECT schemaname AS schema, tablename AS "table", policyname AS name, permissive,
  array_to_json(roles)::text AS roles, cmd AS command, qual AS "using", with_check
FROM pg_policies
WHERE schemaname NOT IN ${SYSTEM}
ORDER BY (schemaname IN ${ENGINE}), schemaname, tablename, policyname
LIMIT ?`,

  statements: `SELECT queryid::text AS queryid, query, calls, total_exec_time, mean_exec_time,
  min_exec_time, max_exec_time, rows, shared_blks_hit, shared_blks_read
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT ?`,

  locks: `SELECT
  blocked.pid AS blocked_pid,
  blocked.usename AS blocked_user,
  blocked.query AS blocked_query,
  blocked.query_start AS blocked_at,
  blocking.pid AS blocking_pid,
  blocking.usename AS blocking_user,
  blocking.query AS blocking_query,
  blocking.state AS blocking_state,
  blocking.wait_event_type,
  blocking.wait_event
FROM pg_stat_activity AS blocked
JOIN pg_locks AS bl ON bl.pid = blocked.pid AND NOT bl.granted
JOIN pg_locks AS gl
  ON gl.locktype = bl.locktype
 AND gl.database IS NOT DISTINCT FROM bl.database
 AND gl.relation IS NOT DISTINCT FROM bl.relation
 AND gl.page IS NOT DISTINCT FROM bl.page
 AND gl.tuple IS NOT DISTINCT FROM bl.tuple
 AND gl.virtualxid IS NOT DISTINCT FROM bl.virtualxid
 AND gl.transactionid IS NOT DISTINCT FROM bl.transactionid
 AND gl.classid IS NOT DISTINCT FROM bl.classid
 AND gl.objid IS NOT DISTINCT FROM bl.objid
 AND gl.objsubid IS NOT DISTINCT FROM bl.objsubid
 AND gl.pid IS DISTINCT FROM bl.pid
 AND gl.granted
JOIN pg_stat_activity AS blocking ON blocking.pid = gl.pid
WHERE blocked.pid <> pg_backend_pid()`,

  advisorStatus: `SELECT name, installed_version
FROM pg_available_extensions
WHERE name IN ('index_advisor', 'hypopg')`,

  advise: `SELECT startup_cost_before, startup_cost_after, total_cost_before, total_cost_after,
  index_statements, errors
FROM index_advisor(?)`,
} as const;

/** A catalog or statistics read this module knows. */
export type CatalogRead = keyof typeof TEXTS;

/**
 * The app login's PostgreSQL connection, or `undefined` for a store on PGlite: a connection
 * there can be another in-memory database than the one the model client opened.
 *
 * @param runtime - Store runtime
 * @param store - Store name
 */
export async function catalogConnection(
  runtime: StoreRuntime,
  store: string,
): Promise<SqlConnection | undefined> {
  if (runtime.modelUrl(store) === undefined) return undefined;
  const connection = await runtime.primarySql();
  return connection?.driverId === "postgres" ? connection : undefined;
}

/**
 * Run one of the fixed reads.
 *
 * @param connection - From {@link catalogConnection}
 * @param read - Which read
 * @param params - Its bound parameters
 */
export async function readCatalog(
  connection: SqlConnection,
  read: CatalogRead,
  params: readonly unknown[] = [],
): Promise<readonly SqlRow[]> {
  if (connection.transaction === undefined) {
    throw new Error(`the ${connection.driverId} driver has no transaction to read catalogs in`);
  }
  return connection.transaction(async (tx) => {
    await tx.exec("SET TRANSACTION READ ONLY");
    return tx.query(TEXTS[read], params);
  });
}
