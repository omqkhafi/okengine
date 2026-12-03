/**
 * Facts from a built OKModel schema, through the public `describe()` only.
 * Not `schema.model` (not public API). `okmodel` loads on first call, so the
 * kernel and edge graphs never import it.
 */
import type { SqlStoreDecl, StoreDecl } from "../elements/store/declare.ts";
import { isEngineTable } from "../elements/store/engine-model.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";
import {
  SCHEMA_FACTS_VERSION,
  type SchemaFacts,
  type SchemaFactsColumn,
  type SchemaFactsSource,
  type SchemaFactsTable,
} from "./types.ts";

/** What `describe()` accepts of a built schema. */
type DescribeInput = Parameters<typeof import("okmodel/migrate").describe>[0];

/** Options for {@link describeSchemaFacts}. */
export interface DescribeFactsOptions {
  /** CLI step: module and export the facts describe. */
  readonly source?: SchemaFactsSource;
  /** CLI that runs the step, named in the file. */
  readonly generator?: string;
  /** Run time (default: now). */
  readonly now?: () => Date;
}

interface CatalogObject {
  readonly kind: string;
  readonly identity: { readonly name: string; readonly parent?: { readonly name: string } };
  readonly definition: Record<string, unknown>;
}

function isCatalogObject(value: unknown): value is CatalogObject {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  const identity = obj["identity"] as Record<string, unknown> | undefined;
  return (
    typeof obj["kind"] === "string" &&
    typeof identity?.["name"] === "string" &&
    typeof obj["definition"] === "object" &&
    obj["definition"] !== null
  );
}

/**
 * SHA-256 (hex) of the catalog document, as `JSON.stringify` writes it.
 * `describe()` returns the document parsed from OKModel's own canonical text,
 * keys already sorted, so this is OKModel's `catalogHash` of the same schema.
 *
 * @param catalog - `describe(schema).catalog`
 */
export function catalogHashOf(catalog: unknown): string {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(catalog)).digest("hex");
}

/**
 * Table and column facts of a catalog document.
 *
 * @param catalog - `describe(schema).catalog`
 */
export function tablesOf(catalog: unknown): SchemaFactsTable[] {
  const objects = (catalog as { objects?: unknown }).objects;
  const list = Array.isArray(objects) ? objects.filter(isCatalogObject) : [];
  const primary = new Map<string, Set<string>>();
  for (const obj of list) {
    if (obj.kind !== "constraint" || obj.definition["constraintKind"] !== "primaryKey") continue;
    const parent = obj.identity.parent?.name;
    const columns = obj.definition["columns"];
    if (parent === undefined || !Array.isArray(columns)) continue;
    primary.set(parent, new Set([...(primary.get(parent) ?? []), ...columns.map(String)]));
  }
  const columnsByTable = new Map<string, SchemaFactsColumn[]>();
  for (const obj of list) {
    if (obj.kind !== "column") continue;
    const table = obj.identity.parent?.name;
    if (table === undefined) continue;
    const def = obj.definition;
    const column: SchemaFactsColumn = {
      name: obj.identity.name,
      type: String(def["dataType"]),
      nullable: def["nullable"] === true,
      hasDefault:
        def["defaultExpression"] !== undefined ||
        def["identity"] !== undefined ||
        def["generated"] !== undefined,
      primaryKey: primary.get(table)?.has(obj.identity.name) === true,
    };
    columnsByTable.set(table, [...(columnsByTable.get(table) ?? []), column]);
  }
  const names = [...new Set(list.filter((o) => o.kind === "table").map((o) => o.identity.name))];
  return names.sort().map((name) => ({
    name,
    engine: isEngineTable(name),
    columns: columnsByTable.get(name) ?? [],
  }));
}

/**
 * Describe a built schema.
 *
 * @param schema - A `schema()` result
 * @param options - CLI-step metadata
 * @throws OkmError from `describe()` for a schema it refuses
 */
export async function describeSchemaFacts(
  schema: object,
  options: DescribeFactsOptions = {},
): Promise<SchemaFacts> {
  const { describe } = await import("okmodel/migrate");
  const description = describe(schema as DescribeInput);
  return {
    version: SCHEMA_FACTS_VERSION,
    ...(options.generator !== undefined ? { generator: options.generator } : {}),
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    ...(options.source !== undefined ? { source: options.source } : {}),
    catalogHash: catalogHashOf(description.catalog),
    minPostgres: description.minPostgres,
    extensions: description.extensions.map((e) => ({ name: e.name, reason: e.reason })),
    tables: tablesOf(description.catalog),
  };
}

const byHash = new Map<string, SchemaFacts>();
const bySchema = new WeakMap<object, Promise<SchemaFacts>>();
let describeRuns = 0;

/** Times {@link schemaFactsInProcess} ran `describe()` in this process (tests). */
export function inProcessDescribeCount(): number {
  return describeRuns;
}

/**
 * Facts of a schema value already loaded in this process: no child process, no
 * file. Memoized per schema value (concurrent callers share one run), and per
 * catalog hash across values.
 *
 * @param schema - A `schema()` result
 */
export function schemaFactsInProcess(schema: object): Promise<SchemaFacts> {
  const known = bySchema.get(schema);
  if (known) return known;
  describeRuns++;
  const run = describeSchemaFacts(schema).then((facts) => {
    const shared = byHash.get(facts.catalogHash) ?? facts;
    byHash.set(facts.catalogHash, shared);
    return shared;
  });
  bySchema.set(schema, run);
  run.catch(() => bySchema.delete(schema));
  return run;
}

/**
 * Facts of every OKModel-schema `store.sql` in a declaration list, by store name.
 *
 * @param stores - `oke({ stores })` / boot declarations
 * @returns `undefined` when none declares an OKModel schema
 */
export async function schemaFactsOfStores(
  stores: readonly StoreDecl[] | undefined,
): Promise<Record<string, SchemaFacts> | undefined> {
  const models = (stores ?? []).filter(
    (decl): decl is SqlStoreDecl & { readonly schema: OkModelSchemaLike } =>
      decl.facet === "sql" && isOkModelSchema(decl.schema),
  );
  if (models.length === 0) return undefined;
  const facts = await Promise.all(models.map((decl) => schemaFactsInProcess(decl.schema)));
  return Object.fromEntries(models.map((decl, i) => [decl.name, facts[i]!]));
}
