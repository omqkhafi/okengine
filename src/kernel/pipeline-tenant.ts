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
 * Resolve tenant id and conditionally union tenant-role scopes.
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
    // A key is its own principal: its creator's membership lends it nothing.
    if (
      !result.id ||
      !userId ||
      auth.apiKeyId ||
      !tenant.flowTenantScoped ||
      tenant.flowPlane === "operator"
    ) {
      return undefined;
    }
    const access = await tenant.store.access(result.id, userId, tenant.now());
    if (!access) return undefined;
    const fromRole = tenantRoleScopes(tenant.store.roles, access.role, access.scopes);
    const ceiling = auth.ceiling;
    for (const scope of ceiling ? narrowTo(fromRole, [...ceiling]) : fromRole) {
      auth.scopes.add(scope);
    }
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
