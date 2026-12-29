/**
 * Store facet declarations — `store.sql` · `store.kv` · `store.files` · `store.index`.
 *
 * Declarations are data; I/O happens only through drivers via the runtime / `fx`.
 */

import type { ColumnClassification, ResourceRef, StoreFacet } from "../../manifest/types.ts";
import { storeRegistry } from "../../kernel/element-registries.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "./okmodel-schema.ts";

/** CDC trigger shape (mirrors kernel `CdcTrigger` without importing it). */
export interface StoreCdcTrigger {
  readonly kind: "cdc";
  readonly table: string;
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
   * CDC trigger: a flow runs once for every insert, update, delete and truncate of
   * the table, from any writer. Input is `{ table, op, key }`; the flow reads the row.
   *
   * @param options - Grants of the registration
   */
  changed(options?: StoreCdcOptions): StoreCdcTrigger;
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

/**
 * Options for {@link store.sql}.
 *
 * @typeParam S - The `schema` value, kept so `fx.store(db)` is typed from it
 */
export interface SqlStoreOptions<S extends OkModelSchemaLike = OkModelSchemaLike> {
  /** Optional human description for Console / docs (falls back to the store name). */
  readonly description?: string;
  /** The OKModel `schema()`. Its client opens at start and closes at stop. */
  readonly schema: S;
  /** Extra classifications the Console masks by: `table → column → tags`. */
  readonly classify?: Readonly<Record<string, Readonly<Record<string, ColumnClassification>>>>;
}

/**
 * SQL store declaration.
 *
 * @typeParam S - The OKModel `schema()` that types `fx.store(db)`
 */
export interface SqlStoreDecl<
  S extends OkModelSchemaLike = OkModelSchemaLike,
> extends StoreDeclBase {
  readonly facet: "sql";
  readonly ref: `sql:${string}`;
  readonly description?: string;
  readonly schema: S;
  readonly classify?: SqlStoreOptions["classify"];
  /**
   * CDC handle — `db.table(orders).changed()`.
   *
   * @param table - OKModel table, or its name
   */
  table(table: unknown): StoreTableCdc;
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

/** Name of an OKModel table; its columns never shadow it. */
function tableNameOf(table: unknown): string {
  const name = typeof table === "string" ? table : (table as { name?: unknown } | null)?.name;
  if (typeof name === "string") return name;
  throw new TypeError("db.table(…): pass a table of the store's OKModel schema, or its name");
}

/**
 * Declare a SQL store.
 *
 * @param name - Store name
 * @param options - The OKModel `schema()`, and classifications
 * @throws when `schema` is missing or is not an OKModel `schema()`
 */
export function sql<const S extends OkModelSchemaLike>(
  name: string,
  options: SqlStoreOptions<S>,
): SqlStoreDecl<S> {
  const schema: unknown = (options as Partial<SqlStoreOptions<S>> | undefined)?.schema;
  if (!isOkModelSchema(schema)) {
    throw new TypeError(
      `oke store: store.sql("${name}") needs an OKModel schema. Pass { schema: schema({ … }) }, with schema from "okmodel".`,
    );
  }
  const decl: SqlStoreDecl<S> = {
    facet: "sql",
    name,
    ref: `sql:${name}`,
    ...(options.description !== undefined ? { description: options.description } : {}),
    schema: options.schema,
    classify: options.classify,
    table(table) {
      const tableName = tableNameOf(table);
      return {
        name: tableName,
        changed(options?: StoreCdcOptions): StoreCdcTrigger {
          const grants = options?.grants;
          return {
            kind: "cdc",
            table: tableName,
            store: name,
            ...(grants !== undefined ? { grants: Object.freeze([...grants]) } : {}),
          };
        },
      };
    },
  };
  storeRegistry.push(decl);
  return decl;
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

/** Public `store` element — four facets. */
export const store = {
  sql,
  kv,
  files,
  index,
} as const;
