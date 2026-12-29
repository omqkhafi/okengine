/**
 * SQL catalog projection for Console Store — indexes, functions, triggers,
 * extensions, RLS policies.
 */

import type { Manifest } from "../../manifest/types.ts";
import { CONSOLE_SCHEMA, ENGINE_SCHEMA } from "../../drivers/engine-schema.ts";
import { isEngineTable } from "../../elements/store/engine-model.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import type { SqlStoreHandle } from "../../elements/store/sql-session.ts";
import {
  isPgExtensionName,
  isPgExtensionVersion,
  PG_AVAILABLE_EXTENSIONS,
  PG_DEFAULT_ENABLED_EXTENSIONS,
  PG_MEMORY_STALE_VERSIONS,
  pgExtensionSource,
  pgExtensionTitle,
  pgExtensionUrl,
  pgExtensionVersionNewer,
  quotePgExtensionName,
} from "../../drivers/pg-extensions.ts";
import {
  buildAlterPolicySql,
  buildCreatePolicySql,
  buildDropPolicySql,
  buildRowSecuritySql,
  isPgIdent,
  isPgTableRef,
  parseSqlPolicyBehavior,
  parseSqlPolicyCommand,
  parseSqlPolicyRoles,
  parseSqlPolicyRowId,
  parseSqlPolicySpec,
  quotePgIdent,
  sqlPolicyRowId,
  emitStoreSchemaPolicySource,
  installOkeRlsHelpers,
} from "../../drivers/pg-rls.ts";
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

/**
 * Live RLS flags (`pg_class.relrowsecurity`) keyed by `schema.table`.
 *
 * @param sql - Open SQL handle
 */
export async function listSqlTableRls(sql: SqlStoreHandle): Promise<ReadonlyMap<string, boolean>> {
  const texts = [
    `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
    `SELECT relname AS name, relrowsecurity AS rls FROM pg_class`,
  ];
  for (const text of texts) {
    try {
      const rows = await sql.raw(text);
      const out = new Map<string, boolean>();
      for (const row of rows) {
        const name = stringOrNull(row.name);
        const rls = asCatalogBool(row.rls);
        if (name !== null && rls !== null) out.set(tableKey(row.schema, name), rls);
      }
      return out;
    } catch {
      /* memory SQL has no JOIN / pg_namespace — try the flat catalog */
    }
  }
  return new Map();
}

/**
 * Live RLS policy counts (`pg_policies`) keyed by `schema.table`.
 *
 * Counts in process — memory SQL has no `GROUP BY` / `COUNT(*)::int`.
 *
 * @param sql - Open SQL handle
 */
export async function listSqlTablePolicyCounts(
  sql: SqlStoreHandle,
): Promise<ReadonlyMap<string, number>> {
  try {
    const rows = await sql.raw(`SELECT * FROM pg_policies`);
    const out = new Map<string, number>();
    for (const row of rows) {
      if (!isAppCatalogSchema(row)) continue;
      const name = stringOrNull(row.tablename ?? row.table);
      if (name === null) continue;
      const key = tableKey(row.schema ?? row.schemaname, name);
      out.set(key, (out.get(key) ?? 0) + 1);
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * Copy RLS flags and policy counts onto SQL table children. Catalog folders
 * are unchanged.
 *
 * @param children - Store list children
 * @param rlsByTable - `schema.table` → RLS enabled
 * @param declared - Manifest RLS by `schema.table`, when the live catalog is empty
 * @param policyCounts - `schema.table` → live + declared policy count
 */
export function applySqlTableRls(
  children: readonly ConsoleStoreChild[],
  rlsByTable: ReadonlyMap<string, boolean>,
  declared?: ReadonlyMap<string, boolean>,
  policyCounts?: ReadonlyMap<string, number>,
): ConsoleStoreChild[] {
  return children.map((child) => {
    if (child.kind !== "table") return child;
    const key = tableKey(child.schema, child.name);
    return {
      ...child,
      rls: rlsByTable.get(key) ?? declared?.get(key) ?? child.rls === true,
      rlsPolicyCount: policyCounts?.get(key) ?? child.rlsPolicyCount ?? 0,
    };
  });
}

/**
 * Key of one table in the RLS and policy maps: two schemas may hold the same table name.
 *
 * @param schema - Schema from the catalog row or child (`public` when it has none)
 * @param table - Table name
 */
export function tableKey(schema: unknown, table: string): string {
  return `${stringOrNull(schema) ?? "public"}.${table}`;
}

function asCatalogBool(value: unknown): boolean | null {
  if (value === true || value === "t" || value === "true") return true;
  if (value === false || value === "f" || value === "false") return false;
  return null;
}

/**
 * Live catalog when the engine has `pg_*` views; otherwise Manifest-derived
 * indexes (PK / unique), empty functions, and the common extension catalog.
 *
 * @param sql - Open SQL handle
 * @param kind - Catalog folder
 * @param manifest - Manifest (fallback indexes)
 * @param storeName - Manifest store key
 * @param limit - Max rows
 */
export async function listSqlCatalog(
  sql: SqlStoreHandle,
  kind: SqlCatalogKind,
  manifest: Manifest | null,
  storeName: string,
  limit: number,
): Promise<readonly Record<string, unknown>[]> {
  const live = await tryLiveCatalog(sql, kind, limit);
  if (kind === "policy") {
    return overlayDeclaredPolicies(live ?? [], manifest, storeName).slice(0, limit);
  }
  if (live) return live;
  if (kind === "index") return manifestIndexes(manifest, storeName).slice(0, limit);
  if (kind === "extension") return fallbackExtensions().slice(0, limit);
  return [];
}

/**
 * Create a row-level security policy (`CREATE POLICY`).
 *
 * @param sql - Open SQL handle
 * @param patch - Policy fields
 */
export async function createSqlPolicy(
  sql: SqlStoreHandle,
  patch: Readonly<Record<string, unknown>>,
): Promise<void> {
  try {
    await installOkeRlsHelpers((stmt) => sql.raw(stmt));
  } catch {
    // Memory / engines without CREATE FUNCTION — CREATE POLICY may still run.
  }
  const spec = parseSqlPolicySpec(patch);
  refuseEngineSchema(spec.table);
  if (patch.enableRls === true) {
    await sql.raw(buildRowSecuritySql(spec.table, true));
  }
  await sql.raw(buildCreatePolicySql(spec));
}

/**
 * Drop a row-level security policy.
 *
 * @param sql - Open SQL handle
 * @param id - Catalog row id (`table:name`)
 */
export async function dropSqlPolicy(sql: SqlStoreHandle, id: string): Promise<void> {
  const { table, name } = parseSqlPolicyRowId(id);
  if (!isPgTableRef(table) || !name.trim()) {
    throw new Error(`invalid policy id "${id}"`);
  }
  refuseEngineSchema(table);
  await sql.raw(buildDropPolicySql(name, table));
}

/**
 * Patch an existing policy. `roles` / `using` / `with_check` run
 * `ALTER POLICY`. `command` / `permissive` drop and recreate.
 *
 * @param sql - Open SQL handle
 * @param id - Catalog row id (`table:name`)
 * @param patch - Grid cell updates
 */
export async function alterSqlPolicy(
  sql: SqlStoreHandle,
  id: string,
  patch: Readonly<Record<string, unknown>>,
): Promise<void> {
  const { table, name } = parseSqlPolicyRowId(id);
  if (!isPgTableRef(table) || !name.trim()) {
    throw new Error(`invalid policy id "${id}"`);
  }
  refuseEngineSchema(table);
  const rows = await listSqlCatalog(sql, "policy", null, "", 500);
  const current = rows.find((row) => String(row.id) === id);
  if (!current) throw new Error(`policy "${id}" not found`);

  const nextCommand =
    parseSqlPolicyCommand(patch.command) ?? parseSqlPolicyCommand(current.command);
  const nextBehavior =
    parseSqlPolicyBehavior(patch.permissive ?? patch.behavior) ??
    parseSqlPolicyBehavior(current.permissive);
  const commandChanged =
    nextCommand !== null && nextCommand !== parseSqlPolicyCommand(current.command);
  const behaviorChanged =
    nextBehavior !== null && nextBehavior !== parseSqlPolicyBehavior(current.permissive);

  if (commandChanged || behaviorChanged) {
    const spec = parseSqlPolicySpec({
      name,
      table,
      command: nextCommand ?? current.command,
      behavior: nextBehavior ?? current.permissive,
      roles: typeof patch.roles === "string" ? patch.roles : catalogText(current.roles, "public"),
      using: typeof patch.using === "string" ? patch.using : catalogText(current.using, ""),
      withCheck:
        typeof patch.with_check === "string"
          ? patch.with_check
          : typeof patch.withCheck === "string"
            ? patch.withCheck
            : catalogText(current.with_check, ""),
    });
    await sql.raw(buildDropPolicySql(name, table));
    await sql.raw(buildCreatePolicySql(spec));
    return;
  }

  const roles = typeof patch.roles === "string" ? parseSqlPolicyRoles(patch.roles) : undefined;
  if (typeof patch.roles === "string" && !roles) throw new Error("invalid policy roles");
  await sql.raw(
    buildAlterPolicySql({
      name,
      table,
      ...(roles ? { roles } : {}),
      ...(typeof patch.using === "string" ? { using: patch.using } : {}),
      ...(typeof patch.with_check === "string"
        ? { withCheck: patch.with_check }
        : typeof patch.withCheck === "string"
          ? { withCheck: patch.withCheck }
          : {}),
    }),
  );
}

/**
 * Enable or disable RLS on a table.
 *
 * @param sql - Open SQL handle
 * @param table - Table name
 * @param enabled - Desired state
 */
export async function setSqlRowSecurity(
  sql: SqlStoreHandle,
  table: string,
  enabled: boolean,
): Promise<void> {
  if (!isPgTableRef(table)) throw new Error(`invalid table name "${table}"`);
  refuseEngineSchema(table);
  await sql.raw(buildRowSecuritySql(table, enabled));
}

/** Row security on an engine table would hide the engine's own rows from it. */
function refuseEngineSchema(table: string): void {
  const dot = table.indexOf(".");
  const schema = dot > 0 ? table.slice(0, dot) : "";
  if (ENGINE_SCHEMAS.has(schema) || isEngineTable(table.slice(dot + 1))) {
    throw new Error(`"${table}" is an engine table: the Console only reads it`);
  }
}

/** Optional `CREATE EXTENSION` clauses. */
export type SqlExtensionCreateOptions = {
  readonly schema?: string;
  readonly version?: string;
  readonly cascade?: boolean;
};

/**
 * Enable or disable a SQL extension (`CREATE` / `DROP EXTENSION`).
 *
 * @param sql - Open SQL handle
 * @param name - Extension name
 * @param enabled - Desired state
 * @param options - Optional SCHEMA / VERSION / CASCADE on create
 */
export async function setSqlExtension(
  sql: SqlStoreHandle,
  name: string,
  enabled: boolean,
  options?: SqlExtensionCreateOptions,
): Promise<void> {
  if (!isPgExtensionName(name)) {
    throw new Error(`invalid extension name "${name}"`);
  }
  const ident = quotePgExtensionName(name);
  if (!enabled) {
    await sql.raw(`DROP EXTENSION IF EXISTS ${ident}`);
    return;
  }
  await sql.raw(buildCreateExtensionSql(name, options));
}

/**
 * `CREATE EXTENSION IF NOT EXISTS` with optional WITH clauses.
 *
 * @param name - Validated extension name
 * @param options - Optional SCHEMA / VERSION / CASCADE
 */
export function buildCreateExtensionSql(name: string, options?: SqlExtensionCreateOptions): string {
  const parts = [`CREATE EXTENSION IF NOT EXISTS ${quotePgExtensionName(name)}`];
  const withParts: string[] = [];
  const schema = options?.schema?.trim() ?? "";
  if (schema !== "") {
    if (!isPgIdent(schema) || schema.toLowerCase() === "pg_catalog") {
      throw new Error(`invalid extension schema "${schema}"`);
    }
    withParts.push(`SCHEMA ${quotePgIdent(schema)}`);
  }
  const version = options?.version?.trim() ?? "";
  if (version !== "") {
    if (!isPgExtensionVersion(version)) {
      throw new Error(`invalid extension version "${version}"`);
    }
    withParts.push(`VERSION '${version}'`);
  }
  if (options?.cascade === true) withParts.push("CASCADE");
  if (withParts.length > 0) parts.push(`WITH ${withParts.join(" ")}`);
  return parts.join(" ");
}

/**
 * Upgrade an installed extension to the engine default, or a specific version.
 *
 * @param sql - Open SQL handle
 * @param name - Extension name
 * @param to - Optional dotted version (`ALTER EXTENSION … UPDATE TO`)
 */
export async function upgradeSqlExtension(
  sql: SqlStoreHandle,
  name: string,
  to?: string,
): Promise<void> {
  if (!isPgExtensionName(name)) {
    throw new Error(`invalid extension name "${name}"`);
  }
  if (to !== undefined && !isPgExtensionVersion(to)) {
    throw new Error(`invalid extension version "${to}"`);
  }
  const ident = quotePgExtensionName(name);
  const text =
    to !== undefined
      ? `ALTER EXTENSION ${ident} UPDATE TO '${to}'`
      : `ALTER EXTENSION ${ident} UPDATE`;
  await sql.raw(text);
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
    };
  }
  if (kind === "function") {
    return {
      name: "Function",
      schema: "Schema",
      args: "Arguments",
      language: "Language",
    };
  }
  if (kind === "trigger") {
    return {
      name: "Trigger",
      schema: "Schema",
      table: "Table",
      function: "Function",
      enabled: "Enabled",
    };
  }
  if (kind === "policy") {
    return {
      name: "Policy",
      schema: "Schema",
      table: "Table",
      origin: "Declared or live-only",
      command: "Command",
      roles: "Roles",
      permissive: "Permissive or restrictive",
      using: "USING expression",
      with_check: "WITH CHECK expression",
      code: "Copy as code",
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
  };
}

async function tryLiveCatalog(
  sql: SqlStoreHandle,
  kind: SqlCatalogKind,
  limit: number,
): Promise<readonly Record<string, unknown>[] | null> {
  const text = liveCatalogSql(kind, limit);
  try {
    const rows = await sql.raw(text);
    if (kind === "extension") return rows.map((row) => projectExtensionRow(row));
    if (kind === "policy") {
      return rows.filter(isAppCatalogSchema).map((row) => projectPolicyRow(row));
    }
    if (kind === "trigger") return rows.map((row) => projectTriggerRow(row));
    return rows;
  } catch {
    return null;
  }
}

function liveCatalogSql(kind: SqlCatalogKind, limit: number): string {
  if (kind === "index") {
    return `SELECT indexname AS name, schemaname AS schema, tablename AS "table", indexdef AS def FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY (schemaname IN (${ENGINE_SCHEMA_LIST})), schemaname, tablename, indexname LIMIT ${limit}`;
  }
  if (kind === "function") {
    return `SELECT p.proname AS name, n.nspname AS schema, pg_get_function_identity_arguments(p.oid) AS args, l.lanname AS language FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1 LIMIT ${limit}`;
  }
  if (kind === "trigger") {
    return `SELECT t.tgname AS name, n.nspname AS schema, c.relname AS "table", p.proname AS function, t.tgenabled AS enabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog', 'information_schema') ORDER BY (n.nspname IN (${ENGINE_SCHEMA_LIST})), n.nspname, c.relname, t.tgname LIMIT ${limit}`;
  }
  if (kind === "policy") {
    // Memory SQL has no `NOT IN`. Filter system schemas after the read.
    return `SELECT * FROM pg_policies ORDER BY tablename, policyname LIMIT ${limit}`;
  }
  return `SELECT name, default_version AS version, comment, installed_version FROM pg_available_extensions ORDER BY name LIMIT ${limit}`;
}

const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema"]);

/** The engine's schemas: listed after the app's, and never edited. */
const ENGINE_SCHEMAS: ReadonlySet<string> = new Set([ENGINE_SCHEMA, CONSOLE_SCHEMA]);
const ENGINE_SCHEMA_LIST = [...ENGINE_SCHEMAS].map((name) => `'${name}'`).join(", ");

function isAppCatalogSchema(row: Record<string, unknown>): boolean {
  const schema = stringOrNull(row.schema ?? row.schemaname) ?? "public";
  return !SYSTEM_SCHEMAS.has(schema);
}

function projectPolicyRow(row: Record<string, unknown>): Record<string, unknown> {
  const name = stringOrNull(row.name ?? row.policyname) ?? "";
  const table = stringOrNull(row.table ?? row.tablename) ?? "";
  const command = stringOrNull(row.command ?? row.cmd) ?? "ALL";
  const roles = rolesText(row.roles);
  const using = stringOrNull(row.using ?? row.qual);
  const withCheck = stringOrNull(row.with_check);
  const permissive = stringOrNull(row.permissive) ?? "PERMISSIVE";
  const schema = stringOrNull(row.schema ?? row.schemaname) ?? "public";
  const ref = schema === "public" ? table : `${schema}.${table}`;
  return {
    id: sqlPolicyRowId(ref, name),
    name,
    table,
    schema,
    command,
    roles,
    permissive,
    using,
    with_check: withCheck,
    origin: stringOrNull(row.origin) ?? "live",
    code: policyCopyAsCode({
      name,
      table,
      command,
      roles,
      permissive,
      using,
      withCheck,
    }),
  };
}

function overlayDeclaredPolicies(
  live: readonly Record<string, unknown>[],
  manifest: Manifest | null,
  storeName: string,
): Record<string, unknown>[] {
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of live) {
    byId.set(String(row.id), { ...row, origin: "live" });
  }
  for (const row of declaredPoliciesFromManifest(manifest, storeName)) {
    const existing = byId.get(row.id);
    byId.set(row.id, existing ? { ...existing, ...row, origin: "declared" } : row);
  }
  return [...byId.values()];
}

function declaredPoliciesFromManifest(
  manifest: Manifest | null,
  storeName: string,
): Array<Record<string, unknown> & { readonly id: string }> {
  const tables = manifest?.stores?.[storeName]?.tables ?? {};
  const out: Array<Record<string, unknown> & { readonly id: string }> = [];
  for (const [table, spec] of Object.entries(tables)) {
    for (const [name, policy] of Object.entries(spec.policies ?? {})) {
      const command = (policy.for ?? "all").toUpperCase();
      const roles = Array.isArray(policy.to) ? policy.to.join(", ") : (policy.to ?? "public");
      const permissive = (policy.as ?? "permissive").toUpperCase();
      out.push({
        id: sqlPolicyRowId(table, name),
        name,
        table,
        schema: "public",
        command,
        roles,
        permissive,
        using: policy.using ?? null,
        with_check: policy.withCheck ?? null,
        origin: "declared",
        code: policyCopyAsCode({
          name,
          table,
          command,
          roles,
          permissive,
          using: policy.using,
          withCheck: policy.withCheck,
        }),
      });
    }
  }
  return out;
}

function policyCopyAsCode(input: {
  readonly name: string;
  readonly table: string;
  readonly command: string;
  readonly roles: string;
  readonly permissive: string;
  readonly using?: string | null;
  readonly withCheck?: string | null;
}): string {
  try {
    return emitStoreSchemaPolicySource(
      parseSqlPolicySpec({
        name: input.name,
        table: input.table,
        command: input.command,
        behavior: input.permissive,
        roles: input.roles,
        using: input.using ?? "",
        withCheck: input.withCheck ?? "",
      }),
    );
  } catch {
    return "";
  }
}

function projectTriggerRow(row: Record<string, unknown>): Record<string, unknown> {
  const enabled = row.enabled;
  return {
    name: stringOrNull(row.name) ?? "",
    schema: stringOrNull(row.schema) ?? "public",
    table: stringOrNull(row.table) ?? "",
    function: stringOrNull(row.function) ?? "",
    enabled: enabled !== "D" && enabled !== false && enabled !== 0,
  };
}

function rolesText(value: unknown): string {
  if (Array.isArray(value)) return value.map((part) => String(part)).join(", ");
  if (typeof value === "string") {
    return value.replace(/^{|}$/g, "").replaceAll('"', "");
  }
  return "public";
}

function projectExtensionRow(row: Record<string, unknown>): Record<string, unknown> {
  const rawName = row.name;
  const name = typeof rawName === "string" || typeof rawName === "number" ? String(rawName) : "";
  const available = stringOrNull(row.available ?? row.default_version ?? row.version);
  const enabled = extensionInstalled(row.installed_version ?? row.enabled);
  const installed = enabled ? stringOrNull(row.installed_version) : null;
  const stale = PG_MEMORY_STALE_VERSIONS[name];
  const current =
    installed ??
    (stale && available && pgExtensionVersionNewer(available, stale) ? stale : available);
  return {
    title: pgExtensionTitle(name),
    name,
    version: current,
    available,
    upgrade: Boolean(available && current && pgExtensionVersionNewer(available, current)),
    comment: row.comment ?? "",
    source: pgExtensionSource(name),
    enabled,
    url: pgExtensionUrl(name),
  };
}

function stringOrNull(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function catalogText(value: unknown, fallback: string): string {
  return stringOrNull(value) ?? fallback;
}

function extensionInstalled(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const t = value.trim().toLowerCase();
    return t !== "" && t !== "false" && t !== "0" && t !== "f";
  }
  return value != null && value !== false;
}

/**
 * Common extension catalog when the engine has no `pg_available_extensions`.
 */
export function fallbackExtensions(): Record<string, unknown>[] {
  const on = new Set(PG_DEFAULT_ENABLED_EXTENSIONS);
  return PG_AVAILABLE_EXTENSIONS.map((ext) =>
    projectExtensionRow({
      name: ext.name,
      version: ext.version,
      comment: ext.comment,
      installed_version: on.has(ext.name)
        ? (PG_MEMORY_STALE_VERSIONS[ext.name] ?? ext.version)
        : null,
    }),
  );
}

function manifestIndexes(manifest: Manifest | null, storeName: string): Record<string, unknown>[] {
  const tables = manifest?.stores?.[storeName]?.tables ?? {};
  const out: Record<string, unknown>[] = [];
  for (const [table, spec] of Object.entries(tables)) {
    const columns = spec?.columns ?? {};
    for (const [col, raw] of Object.entries(columns)) {
      if (!raw || typeof raw !== "object") continue;
      const pk = "primaryKey" in raw && raw.primaryKey === true;
      const unique = "unique" in raw && raw.unique === true;
      if (!pk && !unique) continue;
      out.push({
        name: pk ? `${table}_pkey` : `${table}_${col}_key`,
        schema: "public",
        table,
        columns: col,
        unique: true,
        def: pk ? `PRIMARY KEY (${col})` : `UNIQUE (${col})`,
      });
    }
  }
  return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
}
