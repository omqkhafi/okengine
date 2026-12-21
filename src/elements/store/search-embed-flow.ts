/**
 * System-owned durable CDC flow that embeds `.embed()` columns asynchronously.
 * Writer flows never carry `effects.embeds` — only this flow does.
 */

import type { DeclaredColumn, Manifest } from "../../manifest/types.ts";
import type { Fx } from "../../kernel/fx.ts";
import type { SqlStoreDecl } from "./declare.ts";
import { declaredPk, type CdcPayload, type DeclaredPk } from "../../kernel/cdc-payload.ts";
import { LSH_DEFAULT_K, SearchConfigError } from "./search-errors.ts";
import { embColumn, lshColumn, OKE_SEARCH_PLANES } from "./search-ddl.ts";
import { deserializePlanes, lshBucket, lshBucketToSql } from "./search-lsh.ts";

/**
 * System flow name for a searchable-embed table.
 *
 * @param table - SQL table name
 */
export function searchEmbedFlowName(table: string): string {
  return `_oke_search_embed_${table}`;
}

/**
 * Collect tables that need the system embed CDC flow.
 *
 * @param manifest - Project manifest
 */
export function tablesNeedingSearchEmbed(manifest: Manifest): Array<{
  readonly table: string;
  readonly store: string;
  readonly columns: Array<{ sqlName: string; dims: number; model?: string }>;
  readonly pk: DeclaredPk;
}> {
  const out: Array<{
    readonly table: string;
    readonly store: string;
    readonly columns: Array<{ sqlName: string; dims: number; model?: string }>;
    readonly pk: DeclaredPk;
  }> = [];
  for (const [storeName, store] of Object.entries(manifest.stores ?? {})) {
    if (store.facet !== "sql" || !store.tables) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      const embedCols: Array<{ sqlName: string; dims: number; model?: string }> = [];
      const pk = declaredPk(table.columns);
      for (const [key, col] of Object.entries(table.columns ?? {})) {
        if (!col || typeof col !== "object") continue;
        const c = col as DeclaredColumn;
        if (c.embed) {
          embedCols.push({
            sqlName: c.sqlName ?? key,
            dims: c.embed.dims,
            ...(c.embed.model ? { model: c.embed.model } : {}),
          });
        }
      }
      if (embedCols.length > 0) {
        out.push({ table: tableName, store: storeName, columns: embedCols, pk });
      }
    }
  }
  return out;
}

/**
 * Run one embed step for a CDC event (call inside `fx.step`).
 *
 * The change names the row (`{ table, op, key }`); the step reads the row as it is
 * now. Its own write of the embedding is a change of that row too, so it writes
 * only when the vector or the bucket differs from what is stored: the same text
 * embeds to the same vector, the second pass writes nothing, and the loop ends.
 *
 * @param fx - Flow fx
 * @param table - Table name
 * @param pk - Declared primary key (field name and SQL name)
 * @param columns - Embed columns
 * @param payload - The change
 * @param sqlRef - Resource ref for raw SQL (`sql:app`)
 */
export async function applySearchEmbedCdc(
  fx: Fx,
  table: string,
  pk: DeclaredPk,
  columns: Array<{ sqlName: string; dims: number; model?: string }>,
  payload: CdcPayload,
  sqlRef: `sql:${string}`,
): Promise<void> {
  // A deleted row takes its embeddings with it; a truncate has no row.
  if (payload.op === "delete" || payload.op === "truncate") return;
  const id = payload.key[pk.key];
  if (id === undefined || id === null || id === "") return;

  const store = fx.store({
    kind: "sql",
    name: sqlRef.slice(4),
    ref: sqlRef,
    facet: "sql",
  } as unknown as SqlStoreDecl);

  const selected = columns
    .flatMap((c) => [c.sqlName, embColumn(c.sqlName), lshColumn(c.sqlName)])
    .join(", ");
  const rows = await store.raw(`SELECT ${selected} FROM ${table} WHERE ${pk.sqlName} = ?`, [
    String(id),
  ]);
  const row = rows[0];
  // Gone by now: a later `delete` change is behind this one.
  if (!row) return;

  for (const col of columns) {
    const text = String(row[col.sqlName] ?? "");

    const model = col.model ?? "default";
    const vector = await fx.embed(model, text);
    if (vector.length !== col.dims) {
      throw new SearchConfigError(
        table,
        col.sqlName,
        `embedding length ${vector.length} !== declared dims ${col.dims}`,
      );
    }

    const planesRows = await store.raw(
      `SELECT k, planes FROM ${OKE_SEARCH_PLANES} WHERE table_name = ? AND column_name = ?`,
      [table, col.sqlName],
    );
    const prow = planesRows[0];
    if (!prow) {
      throw new SearchConfigError(
        table,
        col.sqlName,
        "missing hyperplanes — ensure search DDL / search-backfill ran",
      );
    }
    const k = Number(prow["k"] ?? LSH_DEFAULT_K);
    const planes = deserializePlanes(Buffer.from(prow["planes"] as Buffer), k);
    const bucket = lshBucket(vector, planes);

    if (sameEmbedding(row[embColumn(col.sqlName)], vector)) {
      const stored = row[lshColumn(col.sqlName)];
      if (
        stored !== null &&
        stored !== undefined &&
        String(stored) === String(lshBucketToSql(bucket))
      ) {
        continue;
      }
    }

    await store.raw(
      `UPDATE ${table} SET ${embColumn(col.sqlName)} = ?::real[], ${lshColumn(col.sqlName)} = ? WHERE ${pk.sqlName} = ?`,
      [`{${Array.from(vector).join(",")}}`, lshBucketToSql(bucket), String(id)],
    );
  }
}

/**
 * Whether a stored `real[]` is the vector. The column is single precision, so the
 * vector is rounded the same way before it is compared.
 *
 * @param stored - Column value as the driver returns it
 * @param vector - Freshly embedded vector
 */
function sameEmbedding(stored: unknown, vector: ArrayLike<number>): boolean {
  if (!Array.isArray(stored) || stored.length !== vector.length) return false;
  return stored.every((value, i) => Math.fround(Number(value)) === Math.fround(vector[i]!));
}
