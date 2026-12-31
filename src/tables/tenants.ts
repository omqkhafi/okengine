/**
 * Tables of `gate.auth.tenant`: tenants, their members and their own roles.
 * Opt-in next to `okeAuthTables`; spread `okeTenantTables` with it.
 */
import { index, sql, table, t } from "okmodel/pg";

import { engineTable, ms } from "./engine.ts";

/** Tenants. */
// app grant: inserted at creation, locked by every change (`FOR UPDATE` needs update) and
// marked deleted; never deleted, so an id is never reused.
const tenants = table(
  "oke_tenants",
  {
    id: t.text().primaryKey(),
    name: t.text(),
    slug: t.text().nullable(),
    createdAt: ms().sqlName("created_at"),
    createdBy: t.text().sqlName("created_by"),
    deletedAt: ms().nullable().sqlName("deleted_at"),
  },
  {
    ...engineTable(["select", "insert", "update"]),
    // One live tenant per slug, on every instance. A deleted tenant frees its slug.
    indexes: (c) => [
      index(c.slug)
        .unique()
        .name("oke_tenants_slug_idx")
        .where(sql`${c.deletedAt} IS NULL`),
    ],
  },
);

/** Who is in which tenant, and as what. */
// app grant: inserted when added, updated on a role change, deleted on removal.
const members = table(
  "oke_tenant_members",
  {
    id: t.text().primaryKey(),
    tenantId: t.text().references("oke_tenants").sqlName("tenant_id"),
    userId: t.text().sqlName("user_id"),
    role: t.text(),
    createdAt: ms().sqlName("created_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"]),
    indexes: (c) => [
      index(c.tenantId, c.userId).unique().name("oke_tenant_members_user_idx"),
      index(c.userId).name("oke_tenant_members_tenants_idx"),
    ],
  },
);

/** Roles a tenant made for itself. Roles declared in code are not stored. */
// app grant: upserted by a role change, deleted when removed or with its tenant.
const roles = table(
  "oke_tenant_roles",
  {
    tenantId: t.text().references("oke_tenants").sqlName("tenant_id"),
    roleName: t.text().sqlName("role_name"),
    scopes: t.text().default("[]"),
    createdAt: ms().sqlName("created_at"),
    updatedAt: ms().sqlName("updated_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"]),
    primaryKey: ["tenantId", "roleName"],
  },
);

/** Tables of multi-tenancy. */
export const okeTenantTables = [tenants, members, roles] as const;
