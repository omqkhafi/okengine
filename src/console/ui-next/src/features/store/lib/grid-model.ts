/**
 * Store browse → grid row/column model (facet-aware).
 */

import type { StoreQueryResult } from "@/client.ts";
import { expandPiiNames } from "../../../../../../elements/store/classify.ts";
import { formatByteSize, formatKvTtl, kvValueSizeBytes } from "./kv-meta.ts";

/** One normalized grid row. */
export interface StoreGridRow {
  /** Stable row id (SQL id / KV key / Files key / Index hit id). */
  readonly id: string;
  /** Column key → raw value (SQL) or `key`/`value` (KV/Files) / `id`/`score`/`meta` (Index). */
  readonly cells: Readonly<Record<string, unknown>>;
}

/** Column descriptor for the grid. */
export interface StoreGridColumn {
  readonly key: string;
  /** FormField-ish type used for cell variant + badge. */
  readonly type: "string" | "integer" | "json" | "number" | "boolean";
  /** Whether the column is editable in place. */
  readonly editable: boolean;
  /** Whether the column is PII-masked (SQL only). */
  readonly pii: boolean;
  /** Whether the column is the Manifest primary key (SQL only). */
  readonly primaryKey?: boolean;
  /** Optional description from Manifest. */
  readonly description?: string;
  /** Header label when it should differ from {@link StoreGridColumn.key}. */
  readonly label?: string;
  /** Display formatter for derived KV metadata, a name + key badge, or a name that opens the row. */
  readonly format?: "ttl" | "bytes" | "name-key" | "source" | "open";
}

/** Normalized grid model. */
export interface StoreGridModel {
  readonly columns: readonly StoreGridColumn[];
  readonly rows: readonly StoreGridRow[];
  /** Facet delete key kind (`ids` for SQL/Index, `keys` for KV/Files). */
  readonly deleteKind: "ids" | "keys";
  /** Whether any row supports edit. */
  readonly editable: boolean;
}

/** Options for building a model. */
export interface StoreGridModelOptions {
  readonly facet: "sql" | "kv" | "files" | "index";
  readonly data: StoreQueryResult;
  readonly piiColumns?: readonly string[];
  readonly columnTypes?: Readonly<Record<string, "text" | "integer">>;
  readonly columnDescriptions?: Readonly<Record<string, string>>;
  /** Manifest primary-key column names (SQL only). */
  readonly primaryKeyColumns?: readonly string[];
}

/**
 * Build a grid model from a browse result.
 *
 * @param options - Facet + browse payload + Manifest column metadata
 */
export function buildStoreGridModel(options: StoreGridModelOptions): StoreGridModel {
  const {
    facet,
    data,
    piiColumns = [],
    columnTypes = {},
    columnDescriptions = {},
    primaryKeyColumns = [],
  } = options;
  const pii = expandPiiNames(piiColumns);
  const primaryKeys = new Set(primaryKeyColumns);

  if (facet === "sql") {
    const rows = data.rows ?? [];
    const columnKeys = rows.length > 0 ? Object.keys(rows[0] ?? {}) : Object.keys(columnTypes);
    const columns: StoreGridColumn[] = columnKeys.map((key) => ({
      key,
      type: columnTypes[key] === "integer" ? "integer" : "string",
      editable: key !== "id",
      pii: pii.has(key),
      ...(primaryKeys.has(key) ? { primaryKey: true } : {}),
      ...(columnDescriptions[key] !== undefined ? { description: columnDescriptions[key] } : {}),
    }));
    return {
      columns,
      rows: rows.map((row) => ({
        id: sqlRowId(row),
        cells: row,
      })),
      deleteKind: "ids",
      editable: true,
    };
  }

  if (facet === "kv") {
    const keys = data.keys ?? [];
    return {
      columns: [
        { key: "key", type: "string", editable: false, pii: false },
        { key: "value", type: "json", editable: true, pii: false },
        { key: "ttl", type: "number", editable: true, pii: false, format: "ttl" },
        { key: "size", type: "number", editable: false, pii: false, format: "bytes" },
      ],
      rows: keys.map((entry) => ({
        id: entry.key,
        cells: {
          key: entry.key,
          value: entry.value,
          ttl: entry.ttlMs ?? null,
          size: entry.sizeBytes ?? kvValueSizeBytes(entry.value),
        },
      })),
      deleteKind: "keys",
      editable: true,
    };
  }

  if (facet === "files") {
    const keys = data.keys ?? [];
    return {
      columns: [
        { key: "key", type: "string", editable: false, pii: false },
        { key: "size", type: "number", editable: false, pii: false, format: "bytes" },
        { key: "warnings", type: "string", editable: false, pii: false },
      ],
      rows: keys.map((entry) => ({
        id: entry.key,
        cells: {
          key: entry.key,
          size: entry.sizeBytes ?? 0,
          warnings: entry.warnings?.map((w) => w.message).join("; ") ?? "",
        },
      })),
      deleteKind: "keys",
      editable: false,
    };
  }

  const hits = data.hits ?? [];
  const metaKeys = indexHitMetaKeys(hits);
  return {
    columns: [
      { key: "id", type: "string", editable: false, pii: false },
      ...metaKeys.map((key) => ({
        key,
        type: "string" as const,
        editable: false,
        pii: false,
      })),
      { key: "score", type: "number", editable: false, pii: false },
      ...(metaKeys.length === 0
        ? ([{ key: "meta", type: "json", editable: false, pii: false }] as const)
        : []),
    ],
    rows: hits.map((hit) => ({
      id: hit.id,
      cells: {
        id: hit.id,
        score: hit.score,
        ...(metaKeys.length === 0 ? { meta: hit.meta } : {}),
        ...Object.fromEntries(metaKeys.map((key) => [key, hit.meta?.[key]])),
      },
    })),
    deleteKind: "ids",
    editable: false,
  };
}

/** Scalar meta fields to promote — skip vector-as-object keys (`0`,`1`,`2`). */
const INDEX_META_FIRST = ["identifier", "title", "description"] as const;

function indexHitMetaKeys(
  hits: ReadonlyArray<{ readonly meta?: Readonly<Record<string, unknown>> }>,
): readonly string[] {
  const keys = new Set<string>();
  for (const hit of hits) {
    for (const [key, value] of Object.entries(hit.meta ?? {})) {
      if (key === "id" || /^\d+$/.test(key)) continue;
      if (value !== null && typeof value === "object") continue;
      keys.add(key);
    }
  }
  const rest = [...keys].filter((key) => !INDEX_META_FIRST.includes(key as never)).sort();
  return [...INDEX_META_FIRST.filter((key) => keys.has(key)), ...rest];
}

/** Extract a stable SQL row id (`id` / `Id`). */
export function sqlRowId(row: Readonly<Record<string, unknown>>): string {
  const raw = row.id ?? row.Id ?? row.name;
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return "";
}

/** Format a cell value for display. */
export function formatGridCell(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
}

/**
 * True when a SQL column name looks like an instant (`created_at`, `expiresAt`, …).
 *
 * @param key - Column key (camelCase or snake_case)
 */
export function isTemporalColumnKey(key: string): boolean {
  return /(?:^|_)(at|time|timestamp)$/i.test(key) || /(?:At|Time|Timestamp)$/.test(key);
}

/**
 * Format epoch-ms / `Date` / ISO for a temporal column. Returns `null` when the
 * value should keep the default grid formatter (non-temporal or non-instant).
 *
 * @param key - Column key
 * @param value - Raw cell
 */
export function formatTemporalCell(key: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    if (!isTemporalColumnKey(key)) return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value) && isTemporalColumnKey(key)) {
    // Auth / clock system tables store epoch-ms; reject tiny integers (counts).
    if (value < 1_000_000_000_000 || value > 10_000_000_000_000) return null;
    return new Date(value).toISOString();
  }
  return null;
}

/**
 * Format a cell using the column's display hint (TTL / bytes / temporal) when set.
 *
 * @param col - Column descriptor
 * @param value - Raw cell
 */
export function formatStoreCell(col: StoreGridColumn, value: unknown): string {
  if (col.format === "ttl") return formatKvTtl(value);
  if (col.format === "bytes") return formatByteSize(value);
  const temporal = formatTemporalCell(col.key, value);
  if (temporal !== null) return temporal;
  return formatGridCell(value);
}
