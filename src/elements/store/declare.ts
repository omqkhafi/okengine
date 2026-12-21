/**
 * Store facet declarations — `store.sql` · `store.kv` · `store.files` · `store.index`.
 *
 * Declarations are data; I/O happens only through drivers via the runtime / `fx`.
 */

import type { ColumnClassification, ResourceRef, StoreFacet } from "../../manifest/types.ts";
import { storeRegistry } from "../../kernel/element-registries.ts";
import type { OkModelSchemaLike } from "./okmodel-schema.ts";
import { schema } from "./schema-decl.ts";
import { resolveTableName, type TableHandle } from "./table.ts";

/** CDC trigger shape (mirrors kernel `CdcTrigger` without importing it). */
export interface StoreCdcTrigger {
  readonly kind: "cdc";
  readonly table: string;
  readonly column?: string;
  readonly store?: string;
  /** Scopes the flow holds as `system:<flow>` when it runs for a change. */
  readonly grants?: readonly string[];
}

/** Options of {@link StoreTableCdc.changed}: the registration's grants, as on Signal and Clock. */
export interface StoreCdcOptions {
  /** Scopes the handler holds as `system:<flow>`. A CDC flow holds exactly these. */
  readonly grants?: readonly string[];
}

/** Handle from {@link SqlStoreDecl.table}. */
export interface StoreTableCdc {
  readonly name: string;
  /**
   * CDC trigger when `column` (or any column) changes.
   *
   * @param column - Optional column name
   */
  changed(options?: StoreCdcOptions): StoreCdcTrigger;
  changed(column: string, options?: StoreCdcOptions): StoreCdcTrigger;
}

/** Base fields shared by every facet declaration. */
export interface StoreDeclBase {
  /** Facet kind. */
  readonly facet: StoreFacet;
  /** Logical name (becomes the resource suffix). */
  readonly name: string;
  /** Resource ref `facet:name`. */
  readonly ref: ResourceRef;
}

/** What `store.sql({ schema })` takes: a table record, or an OKModel `schema()`. */
export type SqlStoreSchema = Readonly<Record<string, TableHandle | unknown>> | OkModelSchemaLike;

/**
 * What {@link store.sql} returns: the declaration, with `schema` required when it
 * is an OKModel `schema()`. `fx.store(db)` keys its client type on that.
 */
export type TypedSqlStoreDecl<S extends SqlStoreSchema | undefined> = SqlStoreDecl<S> &
  (S extends OkModelSchemaLike ? { readonly schema: S } : unknown);

/**
 * Options for {@link store.sql}.
 *
 * @typeParam S - The `schema` value, kept so `fx.store(db)` is typed from an OKModel schema
 */
export interface SqlStoreOptions<
  S extends SqlStoreSchema | undefined = SqlStoreSchema | undefined,
> {
  /** Optional human description for Console / docs (falls back to the store name). */
  readonly description?: string;
  /**
   * Schema tables — okengine {@link TableHandle}s and/or Drizzle tables, or an
   * OKModel `schema()` (its client opens at start, closes at stop).
   * Classification is read from TableHandle columns when present.
   */
  readonly schema?: S;
  /**
   * Explicit classifications: `table → column → tags`.
   * Merged with schema-derived tags; wins on conflict for the same column.
   */
  readonly classify?: Readonly<Record<string, Readonly<Record<string, ColumnClassification>>>>;
}

/**
 * SQL store declaration.
 *
 * @typeParam S - The `schema` value (an OKModel `schema()` types `fx.store(db)`)
 */
export interface SqlStoreDecl<
  S extends SqlStoreSchema | undefined = SqlStoreSchema | undefined,
> extends StoreDeclBase {
  readonly facet: "sql";
  readonly ref: `sql:${string}`;
  readonly description?: string;
  readonly schema?: S;
  readonly classify?: SqlStoreOptions["classify"];
  /**
   * CDC handle — `db.table(orders).changed("status")`.
   *
   * @param table - Table handle or Drizzle table
   */
  table(table: TableHandle | unknown): StoreTableCdc;
}

/** Options for {@link store.kv}. */
export interface KvStoreOptions {
  /** Optional description. */
  readonly description?: string;
  /**
   * Persist this namespace in SQL (`oke_kv` JSONB on `DATABASE_URL`),
   * not the cache Redis (`REDIS_URL`). Distinct from Flow `durable`.
   */
  readonly durable?: boolean;
  /**
   * Prefix keys with `{tenantId}:` when `gate.auth.tenant` is on.
   * Default `true` then; set `false` for genuinely global namespaces.
   */
  readonly tenantScoped?: boolean;
}

/** KV store declaration. */
export interface KvStoreDecl extends StoreDeclBase {
  readonly facet: "kv";
  readonly ref: `kv:${string}`;
  readonly description?: string;
  readonly durable?: boolean;
  readonly tenantScoped?: boolean;
}

/** Options for {@link store.files}. */
export interface FilesStoreOptions {
  /** Optional description. */
  readonly description?: string;
}

/** Files store declaration. */
export interface FilesStoreDecl extends StoreDeclBase {
  readonly facet: "files";
  readonly ref: `files:${string}`;
  readonly description?: string;
}

/** Options for {@link store.index}. */
export interface IndexStoreOptions {
  /** Optional human description for Console / docs (falls back to the index name). */
  readonly description?: string;
  /** Vector dimensions (default 3 for tests; set explicitly in apps). */
  readonly dims?: number;
}

/** Index store declaration. */
export interface IndexStoreDecl extends StoreDeclBase {
  readonly facet: "index";
  readonly ref: `index:${string}`;
  readonly description?: string;
  readonly dims?: number;
}

/** Any store declaration. */
export type StoreDecl = SqlStoreDecl | KvStoreDecl | FilesStoreDecl | IndexStoreDecl;

/**
 * Every `store.*` facet pushes into the shared {@link storeRegistry}
 * (`src/kernel/element-registries.ts`) so {@link oke} can auto-populate
 * `stores` with zero explicit array — mirrors the {@link on} trigger-drain
 * registry (`src/kernel/on.ts`).
 *
 * Snapshot of every store declared since the last reset.
 */
export function listStores(): readonly StoreDecl[] {
  return storeRegistry.slice();
}

/**
 * Clear the store registry (tests / fresh app adopt).
 *
 * @internal
 */
export function resetStores(): void {
  storeRegistry.length = 0;
}

/**
 * Declare a SQL store.
 *
 * @param name - Store name
 * @param options - Schema / classification
 */
export function sql<const S extends SqlStoreSchema | undefined = undefined>(
  name: string,
  options: SqlStoreOptions<S> = {},
): TypedSqlStoreDecl<S> {
  const decl: SqlStoreDecl<S> = {
    facet: "sql",
    name,
    ref: `sql:${name}`,
    ...(options.description !== undefined ? { description: options.description } : {}),
    schema: options.schema,
    classify: options.classify,
    table(table) {
      const tableName = resolveTableName(table);
      return {
        name: tableName,
        changed(first?: string | StoreCdcOptions, second?: StoreCdcOptions): StoreCdcTrigger {
          const column = typeof first === "string" ? first : undefined;
          const grants = (typeof first === "string" ? second : first)?.grants;
          return {
            kind: "cdc",
            table: tableName,
            ...(column !== undefined ? { column } : {}),
            store: name,
            ...(grants !== undefined ? { grants: Object.freeze([...grants]) } : {}),
          };
        },
      };
    },
  };
  storeRegistry.push(decl);
  return decl as TypedSqlStoreDecl<S>;
}

/**
 * Declare a KV store.
 *
 * @param name - Namespace name
 * @param options - Options
 */
export function kv(name: string, options: KvStoreOptions = {}): KvStoreDecl {
  const decl: KvStoreDecl = {
    facet: "kv",
    name,
    ref: `kv:${name}`,
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.durable === true ? { durable: true } : {}),
    ...(options.tenantScoped !== undefined ? { tenantScoped: options.tenantScoped } : {}),
  };
  storeRegistry.push(decl);
  return decl;
}

/**
 * Declare a files store.
 *
 * @param name - Bucket name
 * @param options - Options
 */
export function files(name: string, options: FilesStoreOptions = {}): FilesStoreDecl {
  const decl: FilesStoreDecl = {
    facet: "files",
    name,
    ref: `files:${name}`,
    ...(options.description !== undefined ? { description: options.description } : {}),
  };
  storeRegistry.push(decl);
  return decl;
}

/**
 * Declare a vector index store.
 *
 * @param name - Index name
 * @param options - Dimensions
 */
export function index(name: string, options: IndexStoreOptions = {}): IndexStoreDecl {
  const decl: IndexStoreDecl = {
    facet: "index",
    name,
    ref: `index:${name}`,
    ...(options.description !== undefined ? { description: options.description } : {}),
    dims: options.dims,
  };
  storeRegistry.push(decl);
  return decl;
}

/** Public `store` element — four facets + abstract schema declare. */
export const store = {
  sql,
  kv,
  files,
  index,
  /** ORM-agnostic table declarations (`store.schema.table`). */
  schema,
} as const;
