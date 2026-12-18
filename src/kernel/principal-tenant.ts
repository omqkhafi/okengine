/**
 * Tenant-table check for worker and Clock jobs — lazy chunk.
 *
 * Kept off the Store-only `oke()` graph: only a tenancy app with a job that
 * has no tenant ever loads it.
 */

import { isOkModelSchema } from "../elements/store/okmodel-schema.ts";

/** OKModel's own tenancy fact for a table: `global` tables carry no tenant. */
function okModelTableIsTenant(table: unknown): boolean {
  return (
    (table as { options?: { tenancy?: { kind?: string } } }).options?.tenancy?.kind !== "global"
  );
}

/**
 * Whether a `store.sql` declares a table that tenancy scopes.
 *
 * - OKModel schema: it sets tenancy and at least one table is not `global`.
 * - Table map: at least one table is not `unscoped()`.
 *
 * @param decl - `store.sql` declaration
 */
export function hasTenantTables(decl: { readonly schema?: unknown }): boolean {
  const schema = decl.schema;
  if (isOkModelSchema(schema)) {
    if (schema.tenancy === undefined) return false;
    return schema.tables.some(okModelTableIsTenant);
  }
  if (typeof schema !== "object" || schema === null) return false;
  return Object.values(schema).some(
    (t) =>
      typeof t === "object" &&
      t !== null &&
      (t as { tenantScoped?: boolean }).tenantScoped !== false,
  );
}

/**
 * Whether one table of a `store.sql` is a tenant table.
 *
 * - OKModel schema: it sets tenancy and the table is not `global`. A table the
 *   schema does not list counts as a tenant table (the safe answer).
 * - Table map: the table is not `unscoped()`. `table` is the object the call
 *   passed, or its name.
 *
 * Reads the declared facts only; no SQL is parsed.
 *
 * @param decl - `store.sql` declaration
 * @param table - Table name (OKModel) or the table the call passed (table map)
 */
export function isTenantTable(decl: { readonly schema?: unknown }, table: unknown): boolean {
  const schema = decl.schema;
  if (isOkModelSchema(schema)) {
    if (schema.tenancy === undefined) return false;
    const found = schema.tables.find((t) => (t as { name?: unknown }).name === table);
    return found === undefined || okModelTableIsTenant(found);
  }
  if (typeof table === "object" && table !== null) {
    return (table as { tenantScoped?: boolean }).tenantScoped !== false;
  }
  if (typeof schema !== "object" || schema === null || typeof table !== "string") {
    return hasTenantTables(decl);
  }
  const entry = Object.entries(schema).find(
    ([key, t]) => key === table || (t as { tableName?: unknown } | null)?.tableName === table,
  );
  return entry === undefined || (entry[1] as { tenantScoped?: boolean }).tenantScoped !== false;
}

/** `tenantId` → `tenant_id`. */
const snake = (key: string): string => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * The tenant a change record belongs to, read from the row itself.
 *
 * Only an OKModel store with column or RLS tenancy declares which column holds
 * the tenant (`schema.tenancy.key`); a `global` table has none. The row image
 * is a database row, so the key is read as written and in snake case.
 * Anything else (a table map, a composite key, a missing or empty value) is
 * `null`: the job then has no tenant, and OKE1840 guards its tenant tables.
 *
 * @param decl - `store.sql` declaration of the changed table
 * @param table - Changed table
 * @param before - Row before the change
 * @param after - Row after the change
 */
export function tenantOfRecord(
  decl: { readonly schema?: unknown },
  table: string,
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>> | null,
): string | null {
  const schema = decl.schema;
  if (!isOkModelSchema(schema) || typeof schema.tenancy?.key !== "string") return null;
  if (!isTenantTable(decl, table)) return null;
  const row = after ?? before;
  if (row === null) return null;
  const value = row[schema.tenancy.key] ?? row[snake(schema.tenancy.key)];
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * Names a client of an OKModel store exposes its tenant tables under: each
 * table's name and its camel-case form. Empty for a store with no tenancy.
 *
 * @param decl - `store.sql` declaration
 */
export function tenantTableNames(decl: { readonly schema?: unknown }): ReadonlySet<string> {
  const names = new Set<string>();
  const schema = decl.schema;
  if (!isOkModelSchema(schema) || schema.tenancy === undefined) return names;
  for (const t of schema.tables) {
    const name = (t as { name?: unknown }).name;
    if (typeof name !== "string" || !okModelTableIsTenant(t)) continue;
    names.add(name);
    names.add(name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase()));
  }
  return names;
}
