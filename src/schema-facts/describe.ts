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
  readonly provenance?: { readonly name?: unknown };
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

/** Field key of each column, by table and SQL column name. Only the columns that differ. */
type ColumnFields = ReadonlyMap<string, ReadonlyMap<string, string>>;

/** The `schema()` value parts {@link columnNames} and {@link columnFlags} read. */
interface FlaggedSchema {
  readonly casing?: unknown;
  readonly tenancy?: { readonly key?: unknown };
  readonly tables?: ReadonlyArray<{
    readonly name?: unknown;
    readonly columns?: Readonly<
      Record<string, { readonly state?: { readonly sqlName?: unknown } }>
    >;
  }>;
}

const casedNames = new Map<string, string>();

/**
 * Names of the tables that declare `watch: watch()` with the change trigger on.
 * `watch({ notify: false })` keeps the methods and installs nothing, so it is
 * not in the set.
 *
 * @param built - A `schema()` result
 */
function watchedTables(built: object): ReadonlySet<string> {
  const out = new Set<string>();
  const tables = (built as { readonly tables?: unknown }).tables;
  if (!Array.isArray(tables)) return out;
  for (const entry of tables as ReadonlyArray<{
    readonly name?: unknown;
    readonly options?: { readonly watch?: { readonly push?: unknown } };
  } | null>) {
    if (typeof entry?.name === "string" && entry.options?.watch?.push === true) out.add(entry.name);
  }
  return out;
}

/**
 * The SQL name `schema({ casing })` gives a field key. OKModel has no public
 * field-to-SQL map, so the key is built as the one column of a throwaway schema
 * and read back from its catalog.
 */
async function casedName(casing: "snake" | "camel", key: string): Promise<string> {
  const id = `${casing}:${key}`;
  const known = casedNames.get(id);
  if (known !== undefined) return known;
  const { schema, table, t } = await import("okmodel/pg");
  const probe = schema({ casing, tables: [table("probe", { [key]: t.text() })] });
  const column = (probe.catalog.objects as readonly CatalogObject[]).find(
    (obj) => obj.kind === "column",
  );
  const sql = column?.identity.name ?? key;
  casedNames.set(id, sql);
  return sql;
}

/**
 * SQL column name of each field key, by table: an explicit `.sqlName()` first,
 * then the schema's casing, else the key itself.
 *
 * @param built - A `schema()` result
 */
async function columnNames(
  built: FlaggedSchema,
): Promise<ReadonlyMap<string, ReadonlyMap<string, string>>> {
  const casing = built.casing === "snake" || built.casing === "camel" ? built.casing : undefined;
  const out = new Map<string, Map<string, string>>();
  for (const tbl of built.tables ?? []) {
    if (typeof tbl.name !== "string") continue;
    const byField = new Map<string, string>();
    for (const [field, column] of Object.entries(tbl.columns ?? {})) {
      const named = column.state?.sqlName;
      byField.set(
        field,
        typeof named === "string" ? named : casing ? await casedName(casing, field) : field,
      );
    }
    // The tenant column the tenancy adds is in the catalog but not among the declared
    // columns: its field is the tenancy key.
    const key = built.tenancy?.key;
    if (typeof key === "string" && !byField.has(key)) {
      const sql = casing ? await casedName(casing, key) : key;
      if (![...byField.values()].includes(sql)) byField.set(key, sql);
    }
    out.set(tbl.name, byField);
  }
  return out;
}

/**
 * The field key of every column whose SQL name differs, by table and SQL name.
 *
 * @param names - {@link columnNames}
 */
function columnFields(names: ReadonlyMap<string, ReadonlyMap<string, string>>): ColumnFields {
  const out = new Map<string, Map<string, string>>();
  for (const [table, byField] of names) {
    const bySql = new Map<string, string>();
    for (const [field, sql] of byField) if (field !== sql) bySql.set(sql, field);
    if (bySql.size > 0) out.set(table, bySql);
  }
  return out;
}

/**
 * The hidden and sensitive columns of a built schema, by SQL column name.
 *
 * `describe().boundary` carries the flags by field name and the catalog is by
 * SQL name; {@link columnNames} maps one to the other.
 *
 * @param names - {@link columnNames}
 * @param boundary - `describe(schema).boundary`
 */
function columnFlags(
  names: ReadonlyMap<string, ReadonlyMap<string, string>>,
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
  for (const [name, byField] of names) {
    const facts = boundary[name];
    if (facts === undefined) continue;
    const byColumn = new Map<string, { hidden?: true; sensitive?: true }>();
    for (const [field, column] of Object.entries(facts.columns)) {
      if (column.hidden === false && !column.sensitive) continue;
      byColumn.set(byField.get(field) ?? field, {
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
 * @param fields - Field key of each column whose SQL name differs ({@link columnFields})
 */
export function tablesOf(
  catalog: unknown,
  flags: ColumnFlags = new Map(),
  fields: ColumnFields = new Map(),
): SchemaFactsTable[] {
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
  // `flags` and `fields` are keyed by the declared table name, which a `casing` schema
  // does not store: the catalog table carries it as `provenance.name`.
  const declaredNames = new Map<string, string>();
  for (const obj of list) {
    const declared = obj.provenance?.name;
    if (obj.kind === "table" && typeof declared === "string" && declared !== obj.identity.name) {
      declaredNames.set(obj.identity.name, declared);
    }
  }
  const columnsByTable = new Map<string, SchemaFactsColumn[]>();
  for (const obj of list) {
    if (obj.kind !== "column") continue;
    const table = obj.identity.parent?.name;
    if (table === undefined) continue;
    const def = obj.definition;
    const declared = declaredNames.get(table) ?? table;
    const column: SchemaFactsColumn = {
      name: obj.identity.name,
      type: String(def["dataType"]),
      nullable: def["nullable"] === true,
      hasDefault:
        def["defaultExpression"] !== undefined ||
        def["identity"] !== undefined ||
        def["generated"] !== undefined,
      primaryKey: primary.get(table)?.has(obj.identity.name) === true,
      ...(fields.get(declared)?.has(obj.identity.name)
        ? { field: fields.get(declared)!.get(obj.identity.name)! }
        : {}),
      ...flags.get(declared)?.get(obj.identity.name),
    };
    columnsByTable.set(table, [...(columnsByTable.get(table) ?? []), column]);
  }
  const names = [...new Set(list.filter((o) => o.kind === "table").map((o) => o.identity.name))];
  return names.sort().map((name) => ({
    name,
    ...(declaredNames.has(name) ? { declared: declaredNames.get(name)! } : {}),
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

/** OKModel's codes for "this field cannot be read from a path". */
const NOT_A_PATH_FIELD: ReadonlySet<string> = new Set(["OKM1104", "OKM1120"]);

/**
 * The schema OKModel writes for a field read from a path (`key`, `updateBy`,
 * `insertIn` and `scope` all write the same one), by field key. A field OKModel
 * does not accept in a path (OKM1104, OKM1120: not a key, not a foreign key) is
 * left out; any other OKModel error is returned in `errors`, by field key, for
 * the Manifest step to warn about. The first pass asks for the field alone
 * (`key` for a primary or unique key, `scope` for a foreign key); the second
 * pairs the left-out fields with a foreign key, for a composite unique key such
 * as `(orgId, slug)`.
 *
 * @param entry - `validators(app).<table>`
 * @param fields - Field keys of the table
 */
function pathFieldsOf(
  entry: TableValidators,
  fields: readonly string[],
): { fields: Record<string, Record<string, unknown>>; errors: Record<string, string> } {
  const out: Record<string, Record<string, unknown>> = {};
  const errors: Record<string, string> = {};
  const read = (
    build: () => RouteJson,
    param: string,
    field: string,
  ): Record<string, unknown> | undefined => {
    try {
      const properties = build().jsonSchema(SCHEMA_FACTS_JSON_TARGET)["properties"] as
        | Record<string, Record<string, unknown>>
        | undefined;
      const found = properties?.[param];
      if (found === undefined) return undefined;
      const { "x-okmodel": _named, ...schemaOf } = found;
      return schemaOf;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === "string" && NOT_A_PATH_FIELD.has(code)) return undefined;
      errors[field] ??= error instanceof Error ? error.message : String(error);
      return undefined;
    }
  };
  const parents: string[] = [];
  for (const field of fields) {
    const alone = read(() => entry.key({ p: field }), "p", field);
    if (alone !== undefined) out[field] = alone;
    const parent = read(() => entry.scope({ p: field }), "p", field);
    if (parent !== undefined) {
      parents.push(field);
      out[field] ??= parent;
    }
  }
  for (const field of fields) {
    if (out[field] !== undefined) continue;
    for (const parent of parents) {
      const paired = read(() => entry.key({ q: parent, p: field }), "p", field);
      if (paired !== undefined) {
        out[field] = paired;
        break;
      }
    }
  }
  for (const field of Object.keys(out)) delete errors[field];
  return { fields: out, errors };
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
    const entry = table.engine ? undefined : shapes[table.declared ?? table.name];
    if (entry === undefined) return table;
    try {
      const path = pathFieldsOf(
        entry,
        table.columns.map((c) => c.field ?? c.name),
      );
      const validators: SchemaFactsValidators = {
        target: SCHEMA_FACTS_JSON_TARGET,
        insert: entry.insert.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        update: entry.update.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        row: entry.row.jsonSchema(SCHEMA_FACTS_JSON_TARGET),
        pathFields: path.fields,
        ...(Object.keys(path.errors).length > 0 ? { pathErrors: path.errors } : {}),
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
  const names = await columnNames(schema as FlaggedSchema);
  const watched = watchedTables(schema);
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
      tablesOf(
        description.catalog,
        columnFlags(names, description.boundary),
        columnFields(names),
      ).map((table) =>
        watched.has(table.declared ?? table.name) ? { ...table, watch: true as const } : table,
      ),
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
