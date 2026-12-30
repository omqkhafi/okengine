/**
 * Facts from a built OKModel schema, through the public `describe()` and
 * `schemaTables()`. Not `schema.model` (not public API). `okmodel` loads on first call, so the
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
  type SchemaFactsDeleteAction,
  type SchemaFactsForeignKey,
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

/** `schemaTables(app)` of `okmodel/validate`: field and SQL names, hidden and sensitive. */
type TablesByName = Readonly<Record<string, import("okmodel/validate").TableFacts | undefined>>;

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
 * The PostgreSQL schema of each table that declares one, by declared name. The
 * catalog of an unapplied schema says `public` for these too.
 *
 * @param built - A `schema()` result
 */
function declaredNamespaces(built: object): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const tables = (built as { readonly tables?: unknown }).tables;
  if (!Array.isArray(tables)) return out;
  for (const entry of tables as ReadonlyArray<{
    readonly name?: unknown;
    readonly options?: { readonly namespace?: unknown };
  } | null>) {
    const namespace = entry?.options?.namespace;
    if (typeof entry?.name === "string" && typeof namespace === "string") {
      out.set(entry.name, namespace);
    }
  }
  return out;
}

/** `definition.references` of a `foreignKey` constraint. */
interface CatalogReference {
  readonly parent: { readonly name: string; readonly namespace?: { readonly name?: unknown } };
  readonly columns: readonly string[];
  readonly onDelete?: SchemaFactsDeleteAction;
}

/**
 * The foreign keys of each table, in a stable order.
 *
 * @param constraints - The catalog's `constraint` objects
 * @param namespaceOf - The schema a table declares, by SQL name
 */
function foreignKeysByTable(
  constraints: readonly CatalogObject[],
  namespaceOf: (table: string) => string | undefined,
): ReadonlyMap<string, SchemaFactsForeignKey[]> {
  const out = new Map<string, SchemaFactsForeignKey[]>();
  for (const { identity, definition } of constraints) {
    if (definition["constraintKind"] !== "foreignKey" || identity.parent === undefined) continue;
    const target = definition["references"] as CatalogReference;
    const table = target.parent.name;
    const schema = namespaceOf(table) ?? target.parent.namespace?.name;
    const key: SchemaFactsForeignKey = {
      columns: [...(definition["columns"] as readonly string[])],
      references: {
        ...(typeof schema === "string" && schema !== "public" ? { schema } : {}),
        table,
        columns: [...target.columns],
      },
      ...(target.onDelete !== undefined ? { onDelete: target.onDelete } : {}),
    };
    out.set(identity.parent.name, [...(out.get(identity.parent.name) ?? []), key]);
  }
  const order = (key: SchemaFactsForeignKey) => JSON.stringify([key.columns, key.references]);
  for (const keys of out.values()) keys.sort((a, b) => (order(a) < order(b) ? -1 : 1));
  return out;
}

/**
 * Table, column and foreign-key facts of a catalog document.
 *
 * @param catalog - `describe(schema).catalog`
 * @param facts - `schemaTables(schema)`: the field of each column, hidden and sensitive
 * @param namespaces - PostgreSQL schema by declared table name, where a table declares one
 */
export function tablesOf(
  catalog: unknown,
  facts: TablesByName = {},
  namespaces: ReadonlyMap<string, string> = new Map(),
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
  // `facts` is keyed by the declared table name, which a `casing` schema does not
  // store: the catalog table carries it as `provenance.name`.
  const declaredNames = new Map<string, string>();
  for (const obj of list) {
    const declared = obj.provenance?.name;
    if (obj.kind === "table" && typeof declared === "string" && declared !== obj.identity.name) {
      declaredNames.set(obj.identity.name, declared);
    }
  }
  const foreignKeys = foreignKeysByTable(
    list.filter((obj) => obj.kind === "constraint"),
    (table) => namespaces.get(declaredNames.get(table) ?? table),
  );
  const columnsByTable = new Map<string, SchemaFactsColumn[]>();
  for (const obj of list) {
    if (obj.kind !== "column") continue;
    const table = obj.identity.parent?.name;
    if (table === undefined) continue;
    const def = obj.definition;
    const entry = facts[declaredNames.get(table) ?? table];
    const field = entry?.field(obj.identity.name);
    const flags = field === undefined ? undefined : entry?.fields[field];
    const column: SchemaFactsColumn = {
      name: obj.identity.name,
      type: String(def["dataType"]),
      nullable: def["nullable"] === true,
      hasDefault:
        def["defaultExpression"] !== undefined ||
        def["identity"] !== undefined ||
        def["generated"] !== undefined,
      primaryKey: primary.get(table)?.has(obj.identity.name) === true,
      ...(field !== undefined && field !== obj.identity.name ? { field } : {}),
      // `hidden: "filter"` is hidden from reads too.
      ...(flags !== undefined && flags.hidden !== false ? { hidden: true as const } : {}),
      ...(flags?.sensitive ? { sensitive: true as const } : {}),
    };
    columnsByTable.set(table, [...(columnsByTable.get(table) ?? []), column]);
  }
  // Restrictive policies only narrow: without a permissive one a table shows no rows.
  const access = new Set<string>();
  const permissive = new Set<string>();
  for (const obj of list) {
    const parent = obj.identity.parent?.name;
    if (obj.kind !== "policy" || parent === undefined) continue;
    if (obj.definition["restrictive"] !== true) permissive.add(parent);
    else if (/^access_(read|create|update|delete)$/.test(obj.identity.name)) access.add(parent);
  }
  const names = [...new Set(list.filter((o) => o.kind === "table").map((o) => o.identity.name))];
  return names.sort().map((name) => ({
    name,
    ...(declaredNames.has(name) ? { declared: declaredNames.get(name)! } : {}),
    engine: isEngineTable(name),
    columns: columnsByTable.get(name) ?? [],
    ...(foreignKeys.has(name) ? { foreignKeys: foreignKeys.get(name)! } : {}),
    ...(access.has(name) && !permissive.has(name) ? { noBaseAccess: true as const } : {}),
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
  const { schemaTables } = await import("okmodel/validate");
  const facts = schemaTables(schema as Parameters<typeof schemaTables>[0]) as TablesByName;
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
      tablesOf(description.catalog, facts, declaredNamespaces(schema)).map((table) =>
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
