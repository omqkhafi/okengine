/**
 * Tenant-table check for worker and Clock jobs — lazy chunk.
 *
 * Kept off the Store-only `oke()` graph: only a tenancy app with a job that
 * has no tenant ever loads it.
 */

import type { OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";

/** OKModel's own tenancy fact for a table: `global` tables carry no tenant. */
function okModelTableIsTenant(table: unknown): boolean {
  return (
    (table as { options?: { tenancy?: { kind?: string } } }).options?.tenancy?.kind !== "global"
  );
}

/** The one part of a `store.sql` declaration these checks read. */
type SchemaOf = { readonly schema: OkModelSchemaLike };

/**
 * Whether a `store.sql` declares a table that tenancy scopes: its schema sets
 * tenancy and at least one table is not `global`.
 *
 * @param decl - `store.sql` declaration
 */
export function hasTenantTables({ schema }: SchemaOf): boolean {
  return schema.tenancy !== undefined && schema.tables.some(okModelTableIsTenant);
}

/**
 * Whether one table of a `store.sql` is a tenant table. A table the schema does
 * not list counts as one (the safe answer).
 *
 * Reads the declared facts only; no SQL is parsed.
 *
 * @param decl - `store.sql` declaration
 * @param table - Table name
 */
export function isTenantTable({ schema }: SchemaOf, table: unknown): boolean {
  if (schema.tenancy === undefined) return false;
  const found = schema.tables.find((t) => (t as { name?: unknown }).name === table);
  return found === undefined || okModelTableIsTenant(found);
}

/**
 * Names a client of an OKModel store exposes its tenant tables under: each
 * table's name and its camel-case form. Empty for a store with no tenancy.
 *
 * @param decl - `store.sql` declaration
 */
export function tenantTableNames({ schema }: SchemaOf): ReadonlySet<string> {
  const names = new Set<string>();
  if (schema.tenancy === undefined) return names;
  for (const t of schema.tables) {
    const name = (t as { name?: unknown }).name;
    if (typeof name !== "string" || !okModelTableIsTenant(t)) continue;
    names.add(name);
    names.add(name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase()));
  }
  return names;
}
