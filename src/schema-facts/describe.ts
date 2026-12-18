/**
 * Facts from a built OKModel schema, through the public `describe()` only.
 * Not `schema.model` (not public API). `okmodel` loads on first call, so the
 * kernel and edge graphs never import it.
 */
import type { SqlStoreDecl, StoreDecl } from "../elements/store/declare.ts";
import { isEngineTable } from "../elements/store/engine-model.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";
import {
  SCHEMA_FACTS_JSON_TARGET,
  SCHEMA_FACTS_VERSION,
  type SchemaFacts,
  type SchemaFactsColumn,
  type SchemaFactsSource,
  type SchemaFactsTable,
  type SchemaFactsValidators,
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

/** Hidden and sensitive columns, by table and SQL column name. */
type ColumnFlags = ReadonlyMap<
  string,
  ReadonlyMap<string, { readonly hidden?: true; readonly sensitive?: true }>
>;

/** The `schema()` value parts {@link columnFlags} reads. */
interface FlaggedSchema {
  readonly tables?: ReadonlyArray<{
    readonly name?: unknown;
    readonly columns?: Readonly<
      Record<string, { readonly state?: { readonly sqlName?: unknown } }>
    >;
  }>;
}

/**
 * The hidden and sensitive columns of a built schema, by SQL column name.
 *
 * `describe().boundary` carries the flags by field name and the catalog is by
 * SQL name; OKModel has no public field-to-SQL map yet, so the SQL name is read
 * from the column's builder state, and a column without one keeps its field name.
 *
 * @param schema - A `schema()` result
 * @param boundary - `describe(schema).boundary`
 */
function columnFlags(
  schema: FlaggedSchema,
  boundary: Readonly<
    Record<
      string,
      {
        readonly columns: Readonly<
          Record<string, { hidden: boolean | "filter"; sensitive: boolean }>
        >;
      }
    >
  >,
): ColumnFlags {
  const out = new Map<string, Map<string, { hidden?: true; sensitive?: true }>>();
  for (const table of schema.tables ?? []) {
    const name = typeof table.name === "string" ? table.name : undefined;
    const facts = name === undefined ? undefined : boundary[name];
    if (name === undefined || facts === undefined) continue;
    const byColumn = new Map<string, { hidden?: true; sensitive?: true }>();
    for (const [field, column] of Object.entries(facts.columns)) {
      if (column.hidden === false && !column.sensitive) continue;
      const sql = table.columns?.[field]?.state?.sqlName;
      byColumn.set(typeof sql === "string" ? sql : field, {
        ...(column.hidden !== false ? { hidden: true as const } : {}),
        ...(column.sensitive ? { sensitive: true as const } : {}),
      });
    }
    if (byColumn.size > 0) out.set(name, byColumn);
  }
  return out;
}

/**
 * Table and column facts of a catalog document.
 *
 * @param catalog - `describe(schema).catalog`
 * @param flags - Hidden and sensitive columns, by table and SQL column name ({@link columnFlags})
 */
export function tablesOf(catalog: unknown, flags: ColumnFlags = new Map()): SchemaFactsTable[] {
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
      ...flags.get(table)?.get(obj.identity.name),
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

/** The part of `validators(app).<table>` the facts read. */
interface TableValidators {
  readonly key: (map: Record<string, string>) => RouteJson;
  readonly scope: (map: Record<string, string>) => RouteJson;
  readonly insert: { jsonSchema(target?: string): Record<string, unknown> };
  readonly update: { jsonSchema(target?: string): Record<string, unknown> };
  readonly row: { jsonSchema(target?: string): Record<string, unknown> };
}

interface RouteJson {
  jsonSchema(target?: string): Record<string, unknown>;
}

/**
 * The schema OKModel writes for a column read from a path (`key`, `updateBy`,
 * `insertIn` and `scope` all write the same one), by column. A column OKModel does
 * not accept in a path is left out. The first pass asks for the column alone
 * (`key` for a primary or unique key, `scope` for a foreign key); the second pairs
 * the left-out columns with a foreign key, for a composite unique key such as
 * `(org_id, slug)`.
 *
 * @param entry - `validators(app).<table>`
 * @param columns - Column names of the table
 */
function pathFieldsOf(
  entry: TableValidators,
  columns: readonly string[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  const read = (build: () => RouteJson, param: string): Record<string, unknown> | undefined => {
    try {
      const properties = build().jsonSchema(SCHEMA_FACTS_JSON_TARGET)["properties"] as
        | Record<string, Record<string, unknown>>
        | undefined;
      const found = properties?.[param];
      if (found === undefined) return undefined;
      const { "x-okmodel": _named, ...field } = found;
      return field;
    } catch {
      return undefined;
    }
  };
  const parents: string[] = [];
  for (const column of columns) {
    const alone = read(() => entry.key({ p: column }), "p");
    if (alone !== undefined) out[column] = alone;
    const parent = read(() => entry.scope({ p: column }), "p");
    if (parent !== undefined) {
      parents.push(column);
      out[column] ??= parent;
    }
  }
  for (const column of columns) {
    if (out[column] !== undefined) continue;
    for (const parent of parents) {
      const paired = read(() => entry.key({ q: parent, p: column }), "p");
      if (paired !== undefined) {
        out[column] = paired;
        break;
      }
    }
  }
  return out;
}

/**
 * The request-boundary JSON Schemas of each table, from OKModel's own
 * `validators(app).<table>.<shape>.jsonSchema()`. A table whose schemas OKModel
 * cannot write keeps no `validators`: the Manifest then shows `"…"` for it,
 * never a guess. Engine tables are not part of the application's API.
 *
 * @param schema - A `schema()` result
 * @param tables - Table facts, without validators
 */
async function withValidators(
  schema: object,
  tables: readonly SchemaFactsTable[],
): Promise<SchemaFactsTable[]> {
  let shapes: Readonly<Record<string, TableValidators | undefined>>;
  try {
    const { validators } = await import("okmodel/validate");
    shapes = validators(schema as Parameters<typeof validators>[0]) as unknown as typeof shapes;
  } catch {
    return [...tables];
  }
  return tables.map((table) => {
    const entry = table.engine ? undefined : shapes[table.name];
    if (entry === undefined) return table;
    try {
      const validators: SchemaFactsValidators = {
        target: SCHEMA_FACTS_JSON_TARGET,
        insert: entry.insert.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        update: entry.update.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        row: entry.row.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        pathFields: pathFieldsOf(
          entry,
          table.columns.map((c) => c.name),
        ),
      };
      return { ...table, validators };
    } catch {
      return table;
    }
  });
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
    catalogHash: description.catalogHash,
    minPostgres: description.minPostgres,
    extensions: description.extensions.map((e) => ({ name: e.name, reason: e.reason })),
    tables: await withValidators(
      schema,
      tablesOf(description.catalog, columnFlags(schema as FlaggedSchema, description.boundary)),
    ),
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
