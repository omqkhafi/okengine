/**
 * The schema `isolation.test.ts` proves tenant isolation on: a signed
 * `okeSession`, a tenant table with no policy of its own, one with an owner and a
 * scope policy, and a table every tenant shares. A function, so the key list and
 * `maxAge` are the caller's (rotation and replay need their own).
 */
import { schema, sql, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";
import "okmodel/policy";

import { okeSession, type OkeSessionOptions } from "../elements/store/session.ts";

/**
 * Build the schema and its session.
 *
 * @param keys - Signing keys, newest first
 * @param maxAge - Default `"30s"`
 */
export function isolationSchema(
  keys: OkeSessionOptions["keys"],
  maxAge?: OkeSessionOptions["maxAge"],
) {
  const session = okeSession({ keys, ...(maxAge !== undefined ? { maxAge } : {}) });

  /** A tenant table with no policy of its own: the tenant policy is all there is. */
  const notes = table("notes", { id: t.identity(), title: t.text() });

  /**
   * A tenant table with an owner policy and a scope policy. Both are restrictive: on a
   * tenant table a permissive policy would OR with the tenant policy and widen it.
   * A row is visible only to its owner, and a row that names a `scope` only to a
   * caller that holds it.
   */
  const docs = table(
    "docs",
    { id: t.identity(), title: t.text(), ownerId: t.text(), scope: t.text().nullable() },
    {
      policies: () => ({
        owner: {
          for: "all",
          as: "restrictive",
          to: "public",
          using: { ownerId: session.handles.principal },
        },
        scope: {
          for: "all",
          as: "restrictive",
          to: "public",
          // A text[] handle cannot sit inside an sql template, so this names its getter.
          using: sql`("scope" is null or (select "public".okm_ctx_scopes()) @> array["scope"])`,
        },
      }),
    },
  );

  /** A table every tenant shares. */
  const plans = table("plans", { id: t.identity(), name: t.text() }, { tenancy: global("shared") });

  const appSchema = schema({
    tables: [notes, docs, plans],
    tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
    session,
  });
  return { schema: appSchema, session };
}
