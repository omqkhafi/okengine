/**
 * Tenant identity + role-scope union — lazy chunk.
 *
 * A static import from {@link ./pipeline.ts} would pin tenant-resolve and
 * the tenant store (and `isApplicationScope`) on every `oke()` graph,
 * including Store-only apps that never enable `gate.auth.tenant`.
 */

import { narrowTo } from "../auth/live-scopes.ts";
import { tenantRoleScopes } from "../auth/tenants.ts";
import { fail, type FlowFailure } from "./errors.ts";
import type { PipelineDeps } from "./pipeline.ts";
import type { InvocationContext } from "./hooks.ts";
import { resolveRequestTenant } from "./tenant-resolve.ts";

/**
 * Resolve tenant id, then add a session's tenant-role scopes, or take from an
 * API key the ones its maker's role no longer gives.
 *
 * @param deps - Pipeline deps (`tenant` must be set)
 * @param ctx - Invocation
 */
export async function applyPipelineTenant(
  deps: PipelineDeps,
  ctx: InvocationContext,
): Promise<FlowFailure | undefined> {
  const tenant = deps.tenant;
  if (!tenant) return undefined;
  const auth = deps.principals.auth;
  auth.sessionScopes ??= new Set(auth.scopes);
  try {
    const result = await resolveRequestTenant({
      config: tenant.config,
      auth,
      claimTenantId: deps.principals.tenant.id,
      request: ctx.request,
      store: tenant.store,
      now: tenant.now,
    });
    if (result.failure) return result.failure;
    deps.principals.tenant.id = result.id;
    deps.principals.cacheRoles = [];
    const userId = auth.userId;
    delete auth.roleScopes;
    if (!result.id || !userId) return undefined;
    // Role scopes exist on tenant-scoped user flows only.
    const roles = tenant.flowTenantScoped && tenant.flowPlane !== "operator";
    // A key is its own principal: its creator's membership lends it nothing.
    if (auth.apiKeyId) {
      const own = auth.keyOwnScopes;
      if (own === undefined) return undefined;
      const fromOwn = new Set(narrowTo(auth.scopes, [...own]));
      if (fromOwn.size === auth.scopes.size) return undefined;
      let kept = fromOwn;
      if (roles) {
        const held = await tenant.store.access(result.id, userId, tenant.now());
        // Not a member and not revoked: kept with `keepKeys`, as it was then.
        if (!held) return undefined;
        const fromRole = tenantRoleScopes(tenant.store.roles, held.role, held.scopes);
        kept = new Set(narrowTo(auth.scopes, [...own, ...fromRole]));
      }
      for (const scope of auth.scopes) if (!kept.has(scope)) auth.scopes.delete(scope);
      return undefined;
    }
    if (!roles) return undefined;
    const access = await tenant.store.access(result.id, userId, tenant.now());
    if (!access) return undefined;
    const fromRole = tenantRoleScopes(tenant.store.roles, access.role, access.scopes);
    const ceiling = auth.ceiling;
    auth.roleScopes = new Set(ceiling ? narrowTo(fromRole, [...ceiling]) : fromRole);
    for (const scope of auth.roleScopes) auth.scopes.add(scope);
    deps.principals.cacheRoles = [access.role];
    return undefined;
  } catch (error) {
    // The database did not answer: an outage, never "not a member" or "no role".
    if ((error as Error).name === "AuthStoreUnavailableError") {
      return fail("ServiceUnavailable", {});
    }
    throw error;
  }
}

/** Short name so the Store-only `oke()` graph does not spell {@link applyPipelineTenant}. */
export { applyPipelineTenant as run };
