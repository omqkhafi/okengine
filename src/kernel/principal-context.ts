/**
 * Principal — the context part.
 *
 * Today: the database stamping bag (`oke.*` settings) taken from the
 * Principal. Later: the signed context. Reads only a {@link Principal}.
 */

import type { RlsIdentity } from "../drivers/pg-rls.ts";
import { rlsIdentityFromAuth } from "../elements/store/rls-identity.ts";
import { ANONYMOUS, type Principal } from "./principal.ts";

/**
 * The stamp `fx.store` hands the database.
 *
 * @param principal - Identity of the work
 * @param gateNames - Gates on the trigger (a worker has none and is not stamped)
 * @param tenantEnabled - `gate.auth.tenant` is on
 */
export function dbContextOf(
  principal: Principal,
  gateNames: readonly string[],
  tenantEnabled: boolean,
): RlsIdentity | null {
  const person = principal.kind === "user" || principal.kind === "service";
  return rlsIdentityFromAuth({
    userId: person && principal.id !== ANONYMOUS ? principal.id : null,
    scopes: principal.scopes,
    gateNames,
    bypass: false,
    operator: false,
    ...(tenantEnabled ? { tenantId: principal.tenant } : {}),
  });
}
