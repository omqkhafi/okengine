/** Real users for Console tests: an identity store, scopes and one tenant. */

import { createIdentityStore } from "../../auth/identity.ts";
import { createLiveScopes } from "../../auth/live-scopes.ts";
import { resolveTenantAuth } from "../../auth/tenant-config.ts";
import { roles } from "../../auth/team-roles.ts";
import { addMember, createTenant, createTenantStore } from "../../auth/tenants.ts";
import { createDirectory, type Directory } from "./directory.ts";

/** A directory over real stores: each user with what `gate.auth.scopes` gives them. */
export async function directoryOf(
  rows: readonly { id: string; scopes: string[]; status?: "suspended"; tenant?: string }[],
): Promise<Directory> {
  const identities = createIdentityStore();
  const declared = roles({ owner: [], viewer: [] });
  const tenants = createTenantStore();
  tenants.roles = declared;
  await createTenant(tenants, { id: "acme", name: "Acme", createdBy: "boss" });
  for (const row of rows) {
    await identities.createUser({
      id: row.id,
      email: `${row.id}@example.com`,
      name: row.id,
      emailVerified: true,
      status: row.status ?? "active",
      createdAt: 1,
      updatedAt: 1,
      extra: {},
    });
    if (row.tenant) {
      await addMember(tenants, { tenantId: row.tenant, userId: row.id, role: "viewer" });
    }
  }
  return createDirectory({
    identities,
    liveScopes: createLiveScopes(
      ({ userId }) => rows.find((row) => row.id === userId)?.scopes ?? [],
    ),
    tenant: resolveTenantAuth({ roles: declared }),
    tenantStore: tenants,
  });
}
