/**
 * Principal — the authorization part.
 *
 * Reads only a {@link Principal}. Scopes today; named conditions later.
 */

import type { Principal } from "./principal.ts";

/**
 * Whether the principal holds every scope.
 *
 * @param principal - Identity
 * @param required - Scopes needed
 */
export function holds(principal: Principal, required: readonly string[]): boolean {
  return required.every((scope) => principal.scopes.includes(scope));
}
