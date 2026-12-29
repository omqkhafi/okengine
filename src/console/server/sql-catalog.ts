/**
 * SQL catalog projection for Console Store: indexes, functions, triggers, extensions and
 * RLS policies. On PostgreSQL the rows are the database's. On PGlite they are what the
 * store's schema declares.
 */

import { engineTableSchema, isEngineTable } from "../../elements/store/engine-model.ts";
import { ACCESS_SCOPES, type OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import type { StoreRuntime } from "../../elements/store/runtime.ts";
import {
  pgExtensionSource,
  pgExtensionTitle,
  pgExtensionUrl,
  pgExtensionVersionNewer,
} from "../../drivers/pg-extensions.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import { catalogConnection, readCatalog } from "./catalog-read.ts";
import { policyCode, type NoPolicyCode, type PolicyFacts } from "./policy-code.ts";
import type { ConsoleStoreChild, ConsoleWillNotFire } from "./store.ts";

/** Catalog folder under a SQL store. */
export type SqlCatalogKind = "index" | "function" | "trigger" | "extension" | "policy";

/** Reserved child names used as `storeQuery` targets. */
export const SQL_CATALOG_CHILDREN = [
  { name: "indexes", kind: "index", label: "Indexes" },
  { name: "functions", kind: "function", label: "Functions" },
  { name: "triggers", kind: "trigger", label: "Triggers" },
  { name: "extensions", kind: "extension", label: "Extensions" },
  { name: "policies", kind: "policy", label: "RLS Policies" },
] as const;

const EMPTY_FIRE: ConsoleWillNotFire = {
  writerFlowIds: [],
  signals: [],
  channels: [],
};

/**
 * Catalog kind for a SQL child name, or null when it is a table.
 *
 * @param name - Store-list child name
 */
export function sqlCatalogKind(name: string): SqlCatalogKind | null {
  const normalized = name.startsWith("__") ? name.slice(2) : name;
  const hit = SQL_CATALOG_CHILDREN.find((row) => row.name === normalized);
  return hit?.kind ?? null;
}

/**
 * Indexes / Functions / Extensions / RLS Policies rows under a SQL store.
 *
 * @param storeRef - e.g. `sql:db`
 */
export function sqlCatalogStoreChildren(storeRef: ResourceRef): ConsoleStoreChild[] {
  return SQL_CATALOG_CHILDREN.map((row) => {
    const effectRef = `${storeRef}/${row.name}` as ResourceRef;
    return {
      name: row.name,
      effectRef,
      kind: row.kind,
      writers: [],
      readers: [],
      cache: {
        producedByRead: `computed:${effectRef}`,
        invalidatedByWrites: [],
        invalidatingFlowIds: [],
      },
      willNotFire: EMPTY_FIRE,
      piiColumns: [],
      columnDescriptions: catalogColumnDescriptions(row.kind),
    };
  });
}

/** One table's row-level security. */
export interface TableRowSecurity {
  readonly rls: boolean;
  readonly policies: number;
}

/**
 * Row-level security of each table, keyed by {@link tableKey}: the database's on PostgreSQL,
 * the schema's on PGlite.
 *
 * @param runtime - Store runtime
 * @param store - Store name
 * @param schema - The store's OKModel schema, when it has one
 */
export async function listTableRowSecurity(
  runtime: StoreRuntime,
  store: string,
  schema: OkModelSchemaLike | undefined,
): Promise<ReadonlyMap<string, TableRowSecurity>> {
  const connection = await catalogConnection(runtime, store);
  if (connection !== undefined) {
    const rows = await readCatalog(connection, "tableRls");
    return new Map(
      rows.map((row) => [
        tableKey(row.schema, String(row.name)),
        { rls: row.rls === true, policies: Number(row.policies) },
      ]),
    );
  }
  if (schema === undefined) return new Map();
  const { objects, schemaOf } = await declaredCatalog(schema);
  const out = new Map<string, TableRowSecurity>();
  for (const object of objects) {
    if (object.kind !== "table") continue;
    const { name } = object.identity;
    const own = objects.filter((o) => o.kind === "policy" && o.identity.parent?.name === name);
    const enabled = (object.definition.rowSecurity as { enable?: boolean } | undefined)?.enable;
    out.set(tableKey(schemaOf(name), name), {
      rls: enabled ?? own.some((o) => o.definition.disabled !== true),
      policies: own.length,
    });
  }
  return out;
}

/**
 * Copy row-level security onto SQL table children. Catalog folders are unchanged, and a table
 * the database does not have keeps no flag.
 *
 * @param children - Store list children
 * @param security - From {@link listTableRowSecurity}
 */
export function applyTableRowSecurity(
  children: readonly ConsoleStoreChild[],
  security: ReadonlyMap<string, TableRowSecurity>,
): ConsoleStoreChild[] {
  return children.map((child) => {
    const found =
      child.kind === "table" ? security.get(tableKey(child.schema, child.name)) : undefined;
    return found === undefined
      ? child
      : { ...child, rls: found.rls, rlsPolicyCount: found.policies };
  });
}

/**
 * Key of one table: two schemas may hold the same table name.
 *
 * @param schema - Schema from the catalog row or child (`public` when it has none)
 * @param table - Table name
 */
export function tableKey(schema: unknown, table: string): string {
  return `${typeof schema === "string" && schema !== "" ? schema : "public"}.${table}`;
}

/**
 * The rows of one catalog folder. Each carries `origin`: `declared` when the store's schema
 * declares the object, `live` when only the database has it, and `available` for an extension
 * the server offers and this database has not installed.
 *
 * @param runtime - Store runtime
 * @param store - Store name
 * @param schema - The store's OKModel schema, when it has one
 * @param kind - Catalog folder
 * @param limit - Max rows
 * @throws When the catalog cannot be read: a failed read is not an empty catalog
 */
export async function listSqlCatalog(
  runtime: StoreRuntime,
  store: string,
  schema: OkModelSchemaLike | undefined,
  kind: SqlCatalogKind,
  limit: number,
): Promise<readonly Record<string, unknown>[]> {
  const connection = await catalogConnection(runtime, store);
  const declared = schema === undefined ? undefined : await declaredCatalog(schema);
  if (connection === undefined) return declared?.rows(kind).slice(0, limit) ?? [];

  const rows = await readCatalog(connection, kind, [limit]);
  const known = new Set((declared?.rows(kind) ?? []).map((row) => originKey(kind, row)));
  return rows.map((row) => {
    const origin = known.has(originKey(kind, row)) ? "declared" : "live";
    if (kind === "extension") {
      const installed = textOrNull(row.installed_version) !== null;
      return {
        ...extensionRow(row),
        origin: origin === "live" && !installed ? "available" : origin,
      };
    }
    if (kind !== "policy") return { ...row, origin };
    return policyRow(
      {
        name: String(row.name),
        command: String(row.command),
        permissive: row.permissive === "PERMISSIVE",
        roles: JSON.parse(String(row.roles)) as string[],
        using: textOrNull(row.using),
        check: textOrNull(row.with_check),
      },
      { table: String(row.table), schema: String(row.schema), origin },
      declared,
    );
  });
}

/** What names an object in both the database and the declared catalog. */
function originKey(kind: SqlCatalogKind, row: Readonly<Record<string, unknown>>): string {
  if (kind === "extension") return String(row.name);
  return [row.schema, row.table ?? "", row.name].map(String).join(".");
}

interface DeclaredObject {
  readonly kind: string;
  readonly identity: {
    readonly name: string;
    readonly parent?: { readonly name: string };
    readonly namespace?: { readonly name?: unknown };
  };
  readonly definition: Readonly<Record<string, unknown>>;
  readonly provenance?: { readonly name?: unknown; readonly origin?: unknown };
}

/** The catalog a schema declares, and the facts about its tables the policy source needs. */
interface DeclaredCatalog {
  readonly objects: readonly DeclaredObject[];
  /** Schema a table lives in. The catalog names `public` for the tables OKE places itself. */
  schemaOf(table: string): string;
  rows(kind: SqlCatalogKind): readonly Record<string, unknown>[];
  /** Why the policy cannot be written as source in this schema, if it cannot. */
  refusal(table: string, policy: PolicyFacts): NoPolicyCode | undefined;
}

const catalogs = new WeakMap<object, Promise<DeclaredCatalog>>();

function declaredCatalog(schema: OkModelSchemaLike): Promise<DeclaredCatalog> {
  let found = catalogs.get(schema);
  if (found === undefined) {
    found = describeCatalog(schema);
    catalogs.set(schema, found);
    found.catch(() => catalogs.delete(schema));
  }
  return found;
}

async function describeCatalog(schema: OkModelSchemaLike): Promise<DeclaredCatalog> {
  const { describe } = await import("okmodel/migrate");
  const described = describe(schema as unknown as Parameters<typeof describe>[0]);
  const objects = described.catalog.objects as unknown as readonly DeclaredObject[];
  const options = new Map<string, TableOptions>();
  for (const entry of schema.tables as readonly ({
    name: string;
    options?: TableOptions;
  } | null)[]) {
    if (entry !== null && entry.options !== undefined) options.set(entry.name, entry.options);
  }
  // A `casing` schema stores another name than the one `table()` was given.
  const optionsOf = (table: string): TableOptions | undefined => {
    const declared = objects.find((o) => o.kind === "table" && o.identity.name === table);
    return options.get(String(declared?.provenance?.name ?? table)) ?? options.get(table);
  };
  const tables = new Set(objects.filter((o) => o.kind === "table").map((o) => o.identity.name));
  const schemaOf = (table: string): string =>
    engineTableSchema(table) ?? optionsOf(table)?.namespace ?? "public";

  const catalog: DeclaredCatalog = {
    objects,
    schemaOf,
    rows(kind) {
      const rows = declaredRows(kind);
      return rows.sort((a, b) => rowOrder(a).localeCompare(rowOrder(b)));
    },
    refusal(table, policy) {
      if (isEngineTable(table)) return "engine";
      if (!tables.has(table)) return "undeclared";
      // The policies row-level security tenancy adds to a tenant table.
      const generated = objects.filter(
        (o) =>
          o.kind === "policy" &&
          o.identity.parent?.name === table &&
          o.provenance?.origin === "trait",
      );
      if (generated.some((o) => o.identity.name === policy.name)) return "tenancy";
      if (
        optionsOf(table)?.policies?.[ACCESS_SCOPES] !== undefined &&
        /^access_(read|create|update|delete)$/.test(policy.name)
      )
        return "access";
      return generated.length > 0 && policy.permissive ? "permissive" : undefined;
    },
  };

  function declaredRows(kind: SqlCatalogKind): Record<string, unknown>[] {
    if (kind === "extension") {
      return described.extensions.map((extension) => ({
        ...extensionRow({
          name: extension.name,
          default_version: null,
          installed_version: null,
          comment: extension.reason,
        }),
        enabled: true,
        origin: "declared",
      }));
    }
    return objects.flatMap((object) => {
      const { name, parent, namespace } = object.identity;
      const table = parent?.name ?? "";
      const { definition } = object;
      if (kind === "index") {
        const constraint = object.kind === "constraint" ? definition.constraintKind : undefined;
        const keyed = constraint === "primaryKey" || constraint === "unique";
        if (object.kind !== "index" && !keyed) return [];
        const columns = ((definition.columns ?? []) as readonly string[]).join(", ");
        return [
          {
            name,
            schema: schemaOf(table),
            table,
            columns,
            unique: keyed || definition.unique === true,
            def: indexText(name, table, columns, constraint, definition),
            origin: "declared",
          },
        ];
      }
      if (object.kind !== kind) return [];
      if (kind === "function") {
        const args = (definition.arguments ?? []) as readonly { name: string; type: string }[];
        return [
          {
            name,
            schema: typeof namespace?.name === "string" ? namespace.name : "public",
            args: args.map((arg) => `${arg.name} ${arg.type}`).join(", "),
            language: definition.language,
            origin: "declared",
          },
        ];
      }
      if (kind === "trigger") {
        return [
          {
            name,
            schema: schemaOf(table),
            table,
            function: (definition.calls as { readonly name: string }).name,
            enabled: true,
            origin: "declared",
          },
        ];
      }
      const expression = textOrNull(definition.expression);
      const insert = definition.checkOnly === true;
      return [
        policyRow(
          {
            name,
            command: String(definition.command).toUpperCase(),
            permissive: definition.restrictive !== true,
            roles: (definition.roles as readonly string[] | undefined) ?? ["public"],
            using: insert ? null : expression,
            check: insert ? expression : textOrNull(definition.check),
          },
          { table, schema: schemaOf(table), origin: "declared" },
          catalog,
        ),
      ];
    });
  }

  return catalog;
}

/** What `table()` keeps of its options, as far as the catalog reads them. */
interface TableOptions {
  readonly namespace?: string;
  readonly policies?: { readonly [ACCESS_SCOPES]?: readonly string[] };
}

/** The app's rows first, then the engine's, each by schema, table and name. */
function rowOrder(row: Readonly<Record<string, unknown>>): string {
  const engine = isEngineTable(String(row.table ?? row.name)) ? "1" : "0";
  return [engine, row.schema ?? "", row.table ?? "", row.name].map(String).join("\u0001");
}

function indexText(
  name: string,
  table: string,
  columns: string,
  constraint: unknown,
  definition: Readonly<Record<string, unknown>>,
): string {
  if (constraint === "primaryKey") return `PRIMARY KEY (${columns})`;
  if (constraint === "unique") return `UNIQUE (${columns})`;
  const method = textOrNull(definition.method) ?? "btree";
  const keys = columns === "" ? (textOrNull(definition.expression) ?? "") : columns;
  const where = textOrNull(definition.predicate);
  return `CREATE ${definition.unique === true ? "UNIQUE " : ""}INDEX ${name} ON ${table} USING ${method} (${keys})${where === null ? "" : ` WHERE ${where}`}`;
}

function policyRow(
  policy: PolicyFacts,
  at: { readonly table: string; readonly schema: string; readonly origin: "declared" | "live" },
  declared: DeclaredCatalog | undefined,
): Record<string, unknown> {
  const refusal = declared === undefined ? "undeclared" : declared.refusal(at.table, policy);
  const code = refusal === undefined ? policyCode(policy) : null;
  return {
    id: `${at.schema === "public" ? "" : `${at.schema}.`}${at.table}:${policy.name}`,
    name: policy.name,
    schema: at.schema,
    table: at.table,
    origin: at.origin,
    command: policy.command,
    roles: policy.roles.join(", "),
    permissive: policy.permissive ? "PERMISSIVE" : "RESTRICTIVE",
    using: policy.using,
    with_check: policy.check,
    code: code ?? "",
    no_code: code === null ? (refusal ?? "text") : null,
  };
}

function extensionRow(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const name = String(row.name);
  const available = textOrNull(row.default_version);
  const installed = textOrNull(row.installed_version);
  return {
    title: pgExtensionTitle(name),
    name,
    version: installed ?? available,
    available,
    upgrade: Boolean(
      available !== null && installed !== null && pgExtensionVersionNewer(available, installed),
    ),
    comment: row.comment ?? "",
    source: pgExtensionSource(name),
    enabled: installed !== null,
    url: pgExtensionUrl(name),
  };
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function catalogColumnDescriptions(kind: SqlCatalogKind): Readonly<Record<string, string>> {
  if (kind === "index") {
    return {
      name: "Index name",
      schema: "Schema",
      table: "Table",
      columns: "Key columns",
      unique: "Unique / primary",
      def: "Definition",
      origin: "Declared in the schema, or only in the database",
    };
  }
  if (kind === "function") {
    return {
      name: "Function",
      schema: "Schema",
      args: "Arguments",
      language: "Language",
      origin: "Declared in the schema, or only in the database",
    };
  }
  if (kind === "trigger") {
    return {
      name: "Trigger",
      schema: "Schema",
      table: "Table",
      function: "Function",
      enabled: "Enabled",
      origin: "Declared in the schema, or only in the database",
    };
  }
  if (kind === "policy") {
    return {
      name: "Policy",
      schema: "Schema",
      table: "Table",
      origin: "Declared in the schema, or only in the database",
      command: "Command",
      roles: "Roles",
      permissive: "Permissive or restrictive",
      using: "USING expression",
      with_check: "WITH CHECK expression",
      code: "OKModel source",
    };
  }
  return {
    title: "Name",
    name: "Key",
    version: "Version",
    comment: "Description",
    source: "Built-in or library",
    enabled: "Installed",
    available: "Newest version on the engine",
    upgrade: "Newer version available",
    url: "Project or docs page",
    origin: "Declared in the schema, only in the database, or available to install",
  };
}
