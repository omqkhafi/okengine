/**
 * Store SQL engine telemetry — pg_stat_statements + pg_locks. Reads only: the app login
 * cannot create an extension, so a missing one is reported with the statement that adds it.
 *
 * Distinct from the SQL console and from Runs SQL. Query TEXT is a named
 * limitation ({@link STORE_SQL_STATS_PII_GAP}); live lock activity is
 * collapsed unless reveal is audited.
 */

import type { ResourceRef } from "../../manifest/types.ts";
import type { SqlConnection } from "../../drivers/types.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import { catalogConnection, readCatalog } from "./catalog-read.ts";

/** Named limitation for engine-native query text (statements + live locks). */
export const STORE_SQL_STATS_PII_GAP = "StoreSqlStatsQueryTextGap" as const;

/** Preload missing — `CREATE EXTENSION` is not enough. */
export const PG_STAT_STATEMENTS_NOT_PRELOADED = "PgStatStatementsNotPreloaded" as const;

/** Driver or vendor does not expose pg_stat_statements. */
export const PG_STAT_STATEMENTS_UNSUPPORTED = "PgStatStatementsUnsupported" as const;

/** The extension was never created in this database. */
export const PG_STAT_STATEMENTS_NOT_CREATED = "PgStatStatementsNotCreated" as const;

/** Statements row cap. */
export const STORE_SQL_STATS_ROW_LIMIT = 200;

/** Lock poll interval the UI should match (infra-list band). */
export const STORE_SQL_LOCKS_POLL_MS = 10_000;

/** Mean exec time (ms) counted as a slow statement. */
export const STORE_SQL_SLOW_MS = 100;

/** Placeholder when live `pg_stat_activity.query` is collapsed. */
export const STORE_SQL_LOCK_QUERY_REDACTED = "[redacted]";

/** What a database administrator runs, by the relation or function that was missing. */
const CREATE_EXTENSION = {
  pg_stat_statements: "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;",
  index_advisor: "CREATE EXTENSION IF NOT EXISTS index_advisor CASCADE;",
} as const;

/** Structured telemetry failure (HTTP error code = {@link StoreSqlStatsError.code}). */
export class StoreSqlStatsError extends Error {
  readonly code:
    | typeof PG_STAT_STATEMENTS_NOT_PRELOADED
    | typeof PG_STAT_STATEMENTS_UNSUPPORTED
    | typeof PG_STAT_STATEMENTS_NOT_CREATED;

  /**
   * @param code - Structured code
   * @param message - Engine or classifier message
   */
  constructor(
    code:
      | typeof PG_STAT_STATEMENTS_NOT_PRELOADED
      | typeof PG_STAT_STATEMENTS_UNSUPPORTED
      | typeof PG_STAT_STATEMENTS_NOT_CREATED,
    message: string,
  ) {
    super(message);
    this.name = "StoreSqlStatsError";
    this.code = code;
  }
}

/** One pg_stat_statements row (normalized column names). */
export interface StoreSqlStatementRow {
  readonly queryid: string | null;
  readonly query: string | null;
  readonly calls: number;
  readonly totalExecMs: number;
  readonly meanExecMs: number;
  readonly minExecMs: number;
  readonly maxExecMs: number;
  readonly rows: number;
  readonly sharedBlksHit: number;
  readonly sharedBlksRead: number;
  readonly cacheHitRate: number | null;
}

/** Cluster KPIs derived from the statement set. */
export interface StoreSqlStatsKpis {
  readonly slowQueries: number;
  readonly cacheHitRate: number | null;
  readonly avgRowsPerCall: number | null;
}

/** Index advisor availability on this engine. */
export interface StoreSqlAdvisorStatus {
  readonly available: boolean;
  readonly installed: boolean;
  readonly hypopgAvailable: boolean;
}

/** `QUERY /console/store/sql/stats` payload. */
export interface StoreSqlStatsResult {
  readonly statements: readonly StoreSqlStatementRow[];
  readonly kpis: StoreSqlStatsKpis;
  readonly limitation: typeof STORE_SQL_STATS_PII_GAP;
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly advisor: StoreSqlAdvisorStatus;
}

/** One blocking pair. */
export interface StoreSqlLockRow {
  readonly blockedPid: number | null;
  readonly blockedUser: string | null;
  readonly blockedQuery: string | null;
  readonly blockedAt: string | null;
  readonly blockingPid: number | null;
  readonly blockingUser: string | null;
  readonly blockingQuery: string | null;
  readonly blockingState: string | null;
  readonly waitEventType: string | null;
  readonly waitEvent: string | null;
}

/** `QUERY /console/store/sql/locks` payload. */
export interface StoreSqlLocksResult {
  readonly rows: readonly StoreSqlLockRow[];
  readonly masked: boolean;
  readonly limitation: typeof STORE_SQL_STATS_PII_GAP;
  readonly pollingMs: typeof STORE_SQL_LOCKS_POLL_MS;
}

/** `POST /console/store/sql/advise` payload. */
export interface StoreSqlAdviseResult {
  readonly startupCostBefore: unknown;
  readonly startupCostAfter: unknown;
  readonly totalCostBefore: unknown;
  readonly totalCostAfter: unknown;
  readonly indexStatements: readonly string[];
  readonly errors: readonly string[];
}

/**
 * Readable text from an `Error` or a Bun.SQL plain-object throw.
 *
 * Objects without `message` / `code` stay empty — `String(object)` is
 * `"[object Object]"` and hides the real failure from the Performance pane.
 *
 * @param err - Driver / SQL failure
 */
export function engineErrorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const record = err as {
      message?: unknown;
      code?: unknown;
      errno?: unknown;
      error?: unknown;
    };
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message;
    }
    const nested = record.error;
    if (nested && typeof nested === "object") {
      const inner = nested as { message?: unknown; data?: unknown };
      if (typeof inner.message === "string" && inner.message.trim().length > 0) {
        return inner.message;
      }
      if (inner.data && typeof inner.data === "object" && "sqlstate" in inner.data) {
        const sqlstate = (inner.data as { sqlstate?: unknown }).sqlstate;
        if (typeof sqlstate === "string" && sqlstate.length > 0) return sqlstate;
      }
    }
    if (typeof record.errno === "string" && /^[0-9A-Z]{5}$/.test(record.errno)) {
      return record.errno;
    }
    if (typeof record.code === "string" && record.code.trim().length > 0) {
      return record.code;
    }
    return "";
  }
  if (err == null) return "";
  return String(err);
}

/**
 * SQLSTATE from a Bun.SQL error, a plain object, or a thrown flow failure.
 *
 * @param err - Driver / SQL failure
 */
function sqlStateOf(err: unknown): string {
  if (!err || typeof err !== "object") return "";
  const record = err as { code?: unknown; errno?: unknown; error?: unknown };
  if (typeof record.code === "string" && /^[0-9A-Z]{5}$/.test(record.code)) return record.code;
  if (typeof record.errno === "string" && /^[0-9A-Z]{5}$/.test(record.errno)) return record.errno;
  const nested = record.error;
  if (nested && typeof nested === "object" && "data" in nested) {
    const data = (nested as { data?: unknown }).data;
    if (data && typeof data === "object" && "sqlstate" in data) {
      const sqlstate = (data as { sqlstate?: unknown }).sqlstate;
      if (typeof sqlstate === "string") return sqlstate;
    }
  }
  if (err instanceof Error && typeof err.cause === "object" && err.cause) {
    return sqlStateOf(err.cause);
  }
  return "";
}

/**
 * Map an engine error to a structured stats code.
 *
 * @param err - Driver / SQL failure
 */
export function classifyPgStatStatementsError(err: unknown): StoreSqlStatsError {
  if (err instanceof StoreSqlStatsError) return err;
  const message = engineErrorText(err);
  const lower = message.toLowerCase();
  if (
    lower.includes("shared_preload") ||
    lower.includes("must be loaded") ||
    lower.includes("must be preloaded")
  ) {
    return new StoreSqlStatsError(PG_STAT_STATEMENTS_NOT_PRELOADED, message);
  }
  if (
    lower.includes("unimplemented") ||
    lower.includes("not yet supported") ||
    lower.includes("is not supported")
  ) {
    return new StoreSqlStatsError(PG_STAT_STATEMENTS_UNSUPPORTED, message);
  }
  // 42P01 undefined_table, 42883 undefined_function: the extension was never created.
  const state = sqlStateOf(err);
  if (state === "42P01" || state === "42883" || lower.includes("does not exist")) {
    const name = lower.includes("index_advisor") ? "index_advisor" : "pg_stat_statements";
    return new StoreSqlStatsError(
      PG_STAT_STATEMENTS_NOT_CREATED,
      `${name} is not installed in this database. A database administrator creates it: ${CREATE_EXTENSION[name]}`,
    );
  }
  return new StoreSqlStatsError(PG_STAT_STATEMENTS_UNSUPPORTED, message);
}

/**
 * Collapse live `pg_stat_activity.query` unless reveal is on.
 *
 * @param query - Raw activity text
 * @param reveal - Audited cleartext
 */
export function maskLockActivityQuery(query: unknown, reveal: boolean): string | null {
  if (query == null) return null;
  const text = String(query);
  if (reveal) return text;
  return text.length === 0 ? text : STORE_SQL_LOCK_QUERY_REDACTED;
}

/**
 * KPI rollup from statement rows.
 *
 * @param rows - Normalized statements
 */
export function computeStatsKpis(rows: readonly StoreSqlStatementRow[]): StoreSqlStatsKpis {
  let slow = 0;
  let hit = 0;
  let read = 0;
  let rowSum = 0;
  let callSum = 0;
  for (const row of rows) {
    if (row.meanExecMs >= STORE_SQL_SLOW_MS) slow += 1;
    hit += row.sharedBlksHit;
    read += row.sharedBlksRead;
    rowSum += row.rows;
    callSum += row.calls;
  }
  const io = hit + read;
  return {
    slowQueries: slow,
    cacheHitRate: io > 0 ? hit / io : null,
    avgRowsPerCall: callSum > 0 ? rowSum / callSum : null,
  };
}

/**
 * Read pg_stat_statements and its KPIs.
 *
 * @param runtime - Store runtime
 * @param ref - SQL store ref (`sql:db`)
 */
export async function queryStoreSqlStats(
  runtime: StoreRuntime,
  ref: ResourceRef,
): Promise<StoreSqlStatsResult> {
  const connection = await openStats(runtime, ref);
  let statements: StoreSqlStatementRow[];
  let advisor: StoreSqlAdvisorStatus;
  try {
    const rows = await readCatalog(connection, "statements", [STORE_SQL_STATS_ROW_LIMIT]);
    statements = rows.map(normalizeStatementRow);
    advisor = advisorStatusOf(await readCatalog(connection, "advisorStatus"));
  } catch (err) {
    throw classifyPgStatStatementsError(err);
  }
  return {
    statements,
    kpis: computeStatsKpis(statements),
    limitation: STORE_SQL_STATS_PII_GAP,
    rowCount: statements.length,
    truncated: statements.length >= STORE_SQL_STATS_ROW_LIMIT,
    advisor,
  };
}

/**
 * Read lock blocking pairs. Live query text is collapsed unless `revealPii`.
 *
 * @param runtime - Store runtime
 * @param ref - SQL store ref
 * @param options - Reveal
 */
export async function queryStoreSqlLocks(
  runtime: StoreRuntime,
  ref: ResourceRef,
  options: { readonly revealPii?: boolean } = {},
): Promise<StoreSqlLocksResult> {
  const connection = await openStats(runtime, ref);
  const reveal = options.revealPii === true;
  try {
    const raw = await readCatalog(connection, "locks");
    return {
      rows: raw.map((row) => normalizeLockRow(row, reveal)),
      masked: !reveal,
      limitation: STORE_SQL_STATS_PII_GAP,
      pollingMs: STORE_SQL_LOCKS_POLL_MS,
    };
  } catch (err) {
    throw classifyPgStatStatementsError(err);
  }
}

/**
 * Normalise captured statement text for `index_advisor(query)`.
 * Trailing semicolons are stripped; additional statements are rejected.
 *
 * @param query - Statement text
 */
export function assertAdviseQuery(query: string): string {
  const trimmed = query.trim().replace(/;+\s*$/, "");
  if (trimmed.length === 0) {
    throw new StoreSqlStatsError(PG_STAT_STATEMENTS_NOT_CREATED, "advise requires query text");
  }
  if (trimmed.includes(";")) {
    throw new StoreSqlStatsError(
      PG_STAT_STATEMENTS_NOT_CREATED,
      "Query must not contain a semicolon",
    );
  }
  return trimmed;
}

/**
 * Run `index_advisor(query)`. The statement is a bound parameter, never part of the text.
 *
 * @param runtime - Store runtime
 * @param ref - SQL store ref
 * @param query - Captured statement text (typically `$n` fingerprints)
 */
export async function adviseStoreSqlIndex(
  runtime: StoreRuntime,
  ref: ResourceRef,
  query: string,
): Promise<StoreSqlAdviseResult> {
  const connection = await openStats(runtime, ref);
  const trimmed = assertAdviseQuery(query);
  try {
    const rows = await readCatalog(connection, "advise", [trimmed]);
    const row = rows[0] ?? {};
    return {
      startupCostBefore: row.startup_cost_before ?? null,
      startupCostAfter: row.startup_cost_after ?? null,
      totalCostBefore: row.total_cost_before ?? null,
      totalCostAfter: row.total_cost_after ?? null,
      indexStatements: asStringArray(row.index_statements),
      errors: asStringArray(row.errors),
    };
  } catch (err) {
    throw classifyPgStatStatementsError(err);
  }
}

async function openStats(runtime: StoreRuntime, ref: ResourceRef): Promise<SqlConnection> {
  const store = runtime.declarations.get(ref);
  if (store?.facet !== "sql") {
    throw new StoreSqlStatsError(PG_STAT_STATEMENTS_UNSUPPORTED, `Unknown SQL store: ${ref}`);
  }
  const connection = await catalogConnection(runtime, store.name);
  if (connection === undefined) {
    throw new StoreSqlStatsError(
      PG_STAT_STATEMENTS_UNSUPPORTED,
      "SQL statistics need PostgreSQL: this store has no PostgreSQL connection",
    );
  }
  return connection;
}

function advisorStatusOf(rows: readonly Record<string, unknown>[]): StoreSqlAdvisorStatus {
  const advisor = rows.find((row) => row.name === "index_advisor");
  return {
    available: advisor !== undefined,
    installed: advisor?.installed_version != null,
    hypopgAvailable: rows.some((row) => row.name === "hypopg"),
  };
}

function normalizeStatementRow(row: Record<string, unknown>): StoreSqlStatementRow {
  const hit = asNumber(row.shared_blks_hit);
  const read = asNumber(row.shared_blks_read);
  const io = hit + read;
  return {
    queryid: row.queryid == null ? null : String(row.queryid),
    query: row.query == null ? null : String(row.query),
    calls: asNumber(row.calls),
    totalExecMs: asNumber(row.total_exec_time),
    meanExecMs: asNumber(row.mean_exec_time),
    minExecMs: asNumber(row.min_exec_time),
    maxExecMs: asNumber(row.max_exec_time),
    rows: asNumber(row.rows),
    sharedBlksHit: hit,
    sharedBlksRead: read,
    cacheHitRate: io > 0 ? hit / io : null,
  };
}

function normalizeLockRow(row: Record<string, unknown>, reveal: boolean): StoreSqlLockRow {
  return {
    blockedPid: asNullableNumber(row.blocked_pid),
    blockedUser: asNullableString(row.blocked_user),
    blockedQuery: maskLockActivityQuery(row.blocked_query, reveal),
    blockedAt: asNullableString(row.blocked_at),
    blockingPid: asNullableNumber(row.blocking_pid),
    blockingUser: asNullableString(row.blocking_user),
    blockingQuery: maskLockActivityQuery(row.blocking_query, reveal),
    blockingState: asNullableString(row.blocking_state),
    waitEventType: asNullableString(row.wait_event_type),
    waitEvent: asNullableString(row.wait_event),
  };
}

function asNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function asNullableNumber(value: unknown): number | null {
  if (value == null) return null;
  const n = asNumber(value);
  return n === 0 && (value === "" || value === false) ? null : n;
}

function asNullableString(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

function asStringArray(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((part) => part.replaceAll(/^"|"$/g, "").trim())
        .filter((part) => part.length > 0);
    }
  }
  return [];
}
