/**
 * CDC flow payload — `{ table, op, key }`, from the OKModel change feed.
 *
 * PK lookup reuses the Manifest `DeclaredColumn.primaryKey` walk proven by
 * search-embed (not `resolvePkColumn`'s `"id"`/`"code"` heuristics).
 */

import type { DeclaredColumn, Manifest, Table } from "../manifest/types.ts";

/** What happened to the row: the op of the OKModel change feed. */
export type CdcOp = "insert" | "update" | "delete" | "truncate";

/**
 * Payload for a CDC invocation. It names the row; it does not carry it. The Flow
 * reads the row itself, so it always sees the row as it is now, and a change
 * that is old by the time the job runs is not acted on as if it were current.
 * A `truncate` has an empty `key`.
 */
export interface CdcPayload {
  readonly table: string;
  readonly op: CdcOp;
  /** Primary key of the row, by the table's field names. */
  readonly key: Readonly<Record<string, unknown>>;
}

/** JS key + SQL name for a declared primary-key column. */
export interface DeclaredPk {
  readonly key: string;
  readonly sqlName: string;
}

const DEFAULT_PK: DeclaredPk = { key: "id", sqlName: "id" };

/**
 * Declared PK from a Manifest table column map.
 * `primaryKey: true` wins; otherwise `"id"`.
 *
 * @param columns - Manifest `tables.*.columns`
 */
export function declaredPk(columns: Table["columns"] | undefined): DeclaredPk {
  for (const [key, col] of Object.entries(columns ?? {})) {
    if (!col || typeof col !== "object") continue;
    const c = col as DeclaredColumn;
    if (c.primaryKey === true) return { key, sqlName: c.sqlName ?? key };
  }
  return DEFAULT_PK;
}

/**
 * SQL name of the declared PK (search-embed SQL `WHERE` uses this).
 *
 * @param columns - Manifest `tables.*.columns`
 */
export function declaredPkColumn(columns: Table["columns"] | undefined): string {
  return declaredPk(columns).sqlName;
}

/**
 * Table name → declared PK for every SQL table in the Manifest.
 *
 * @param manifest - Compiled Manifest (optional)
 */
export function pkColumnByTableFromManifest(
  manifest: Pick<Manifest, "stores"> | undefined,
): ReadonlyMap<string, DeclaredPk> {
  const out = new Map<string, DeclaredPk>();
  for (const store of Object.values(manifest?.stores ?? {})) {
    if (store.facet !== "sql" || !store.tables) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      out.set(tableName, declaredPk(table.columns));
    }
  }
  return out;
}
