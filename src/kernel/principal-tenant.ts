/**
 * Tenant-table check for worker and Clock jobs — lazy chunk.
 *
 * Kept off the Store-only `oke()` graph: only a tenancy app with a job that
 * has no tenant ever loads it.
 */

import { isOkModelSchema } from "../elements/store/okmodel-schema.ts";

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
    return schema.tables.some(
      (t) =>
        (t as { options?: { tenancy?: { kind?: string } } }).options?.tenancy?.kind !== "global",
    );
  }
  if (typeof schema !== "object" || schema === null) return false;
  return Object.values(schema).some(
    (t) =>
      typeof t === "object" &&
      t !== null &&
      (t as { tenantScoped?: boolean }).tenantScoped !== false,
  );
}
