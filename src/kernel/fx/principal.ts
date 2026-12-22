/**
 * Principal shapes exposed on `fx`.
 *
 * @module
 */

import type { FxAuthIdentity, FxAuthKeyMethods } from "../fx-auth-keys.ts";
import type { FxAuthTenantMethods } from "../fx-auth-tenants.ts";

/** Auth principal on the user plane. */
export interface FxAuth extends FxAuthIdentity, FxAuthKeyMethods, FxAuthTenantMethods {}

/** Operator principal on the Console plane. */
export interface FxOperator {
  readonly id: string | null;
}

/**
 * Read-only originating identity for audit / attribution.
 * Never consulted by gate evaluation — authorization stays on {@link Fx.auth}.
 */
export interface FxPrincipal {
  readonly userId: string | null;
  readonly operatorId: string | null;
  readonly scopes: ReadonlySet<string>;
  readonly verified?: boolean;
  readonly plane?: "user" | "operator";
}

/**
 * Freeze a principal snapshot for propagation across {@link Fx.call}.
 *
 * @param p - Live or frozen principal
 */
export function freezePrincipal(p: FxPrincipal): FxPrincipal {
  return {
    userId: p.userId,
    operatorId: p.operatorId,
    scopes: new Set(p.scopes),
    ...(p.verified !== undefined ? { verified: p.verified } : {}),
    ...(p.plane !== undefined ? { plane: p.plane } : {}),
  };
}

/** Active tenant (multi-tenancy as a dimension of `fx`). */
export interface FxTenant {
  readonly id: string | null;
}
