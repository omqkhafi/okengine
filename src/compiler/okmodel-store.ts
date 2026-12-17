/**
 * OKModel `store.sql` in the Manifest.
 *
 * The compiler cannot run the schema, so a store's tables come from schema
 * facts (`schema-facts/`): the CLI step's file, or facts the caller computed
 * from a schema value it already holds. This module binds facts to stores and
 * fills `Store.tables` in the existing shape, so Console, MCP and doctor read
 * it unchanged.
 */
import type { DeclaredColumn, Store, Table } from "../manifest/types.ts";
import type { SchemaFacts, SchemaFactsColumn, SchemaFactsInput } from "../schema-facts/types.ts";

/** A `store.sql(name, { schema: <identifier> })` the compiler saw. */
export interface ModelSchemaRef {
  readonly store: string;
  /** The identifier passed as `schema`. */
  readonly identifier: string;
  /** File the declaration is in, relative to the app root. */
  readonly file: string;
}

/**
 * True for a store filled from OKModel facts. The checks that read a table's
 * RLS policies, live flag or search columns skip these stores on purpose:
 * see {@link applySchemaFacts}.
 *
 * @param store - Manifest store
 */
export function isModelStore(store: Store): boolean {
  return store.okmodel !== undefined;
}

const DIRECT_TYPES: ReadonlySet<string> = new Set([
  "text",
  "boolean",
  "smallint",
  "integer",
  "bigint",
  "numeric",
  "real",
  "json",
  "jsonb",
  "uuid",
  "time",
  "timestamp",
  "date",
  "interval",
  "point",
  "line",
  "bytea",
  "inet",
  "cidr",
  "macaddr",
  "macaddr8",
]);

/**
 * Map a catalog data type to the Manifest column vocabulary. A type the
 * vocabulary has no word for (arrays, ranges, `citext`, enums, domains)
 * leaves `type` out; the column is still listed.
 *
 * @param dataType - Catalog `dataType`
 */
function mapType(
  dataType: string,
): Pick<DeclaredColumn, "type" | "length" | "withTimezone" | "precision" | "scale"> {
  if (DIRECT_TYPES.has(dataType)) return { type: dataType as DeclaredColumn["type"] };
  if (dataType === "timestamptz") return { type: "timestamp", withTimezone: true };
  if (dataType === "timetz") return { type: "time", withTimezone: true };
  if (dataType === "double precision") return { type: "doublePrecision" };
  const sized = /^(varchar|char)\((\d+)\)$/.exec(dataType);
  if (sized) return { type: sized[1] as "varchar" | "char", length: Number(sized[2]) };
  const numeric = /^numeric\((\d+)(?:,\s*(\d+))?\)$/.exec(dataType);
  if (numeric) {
    return {
      type: "numeric",
      precision: Number(numeric[1]),
      ...(numeric[2] !== undefined ? { scale: Number(numeric[2]) } : {}),
    };
  }
  return {};
}

function columnOf(column: SchemaFactsColumn): DeclaredColumn {
  return {
    ...mapType(column.type),
    nullable: column.nullable,
    ...(column.primaryKey ? { primaryKey: true } : {}),
    // The Manifest tag is `sensitive`, not `pii`. `hidden` stays in the facts: the
    // client never returns it, so the Console has nothing to mask.
    ...(column.sensitive === true ? { sensitive: true } : {}),
  };
}

/** Write one store's facts into the Manifest store. */
function fillStore(store: Store, facts: SchemaFacts): void {
  const tables: Record<string, Table> = {};
  const engine: string[] = [];
  for (const table of facts.tables) {
    if (table.engine) {
      engine.push(table.name);
      continue;
    }
    tables[table.name] = {
      columns: Object.fromEntries(table.columns.map((c) => [c.name, columnOf(c)])),
    };
  }
  delete store.tables;
  if (Object.keys(tables).length > 0) store.tables = tables;
  if (engine.length > 0) store.engineTables = engine.sort();
  store.okmodel = {
    catalogHash: facts.catalogHash,
    minPostgres: facts.minPostgres,
    extensions: facts.extensions.map((e) => e.name).sort(),
  };
}

/** Where a store's `schema` identifier is declared. */
export type DefinitionOf = (
  file: string,
  identifier: string,
) => { readonly file: string; readonly name: string } | undefined;

/**
 * Fill every OKModel store the facts cover.
 *
 * A store takes, in order: in-process facts under its name; else the file's
 * facts when its `schema` identifier is declared where the file says the
 * schema module is (re-exports followed). A store neither covers keeps no
 * tables, as before.
 *
 * Checks that read `Store.tables` and what they do with an OKModel store
 * (`isModelStore`):
 *
 * - **tenant-safe** (`assertTenantSafeSchema`): skipped. It demands an
 *   `oke.tenant()` RLS policy on each table; OKModel declares tenancy on the
 *   schema (`schema({ tenancy })`) and refuses a table without a decision when
 *   the schema is built, so the Manifest has no policies to read.
 * - **live** (`applyLiveDefaults`): skipped. Live queries run on the table-record
 *   store; the OKModel client has no live path yet. Tables are not marked
 *   `live` and no `oke/live/*` signals are synthesized.
 * - **search** (`resolveSearchEmbedDefaults`, `assertSearchConfig`): skipped.
 *   Facts carry no `.searchable()`/`.embed()` declarations, so there is nothing
 *   to resolve or to refuse.
 *
 * @param stores - Manifest stores, by name
 * @param refs - OKModel-shaped declarations the compiler found
 * @param input - Facts from the file and/or a loaded schema
 * @param definition - Resolves an identifier to its declaring module
 */
export function applySchemaFacts(
  stores: Record<string, Store>,
  refs: readonly ModelSchemaRef[],
  input: SchemaFactsInput,
  definition: DefinitionOf,
): void {
  for (const [name, store] of Object.entries(stores)) {
    if (store.facet !== "sql") continue;
    const inProcess = input.stores?.[name];
    if (inProcess) {
      fillStore(store, inProcess);
      continue;
    }
    const source = input.file?.source;
    if (!input.file || !source) continue;
    const ref = refs.find((r) => r.store === name);
    const where = ref ? definition(ref.file, ref.identifier) : undefined;
    if (where?.file === source.path && where.name === source.export) fillStore(store, input.file);
  }
}
