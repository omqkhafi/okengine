/**
 * The principal a "view as" assumes, resolved from the picker.
 *
 * Reads, edits and Call API invokes all take this value. On an OKModel store its user,
 * scopes and tenant are signed into the session the database checks.
 */

import type { Manifest } from "../../manifest/types.ts";

/** An assumed principal. */
export interface ConsoleViewAs {
  /** The gate the principal stands for (`public`, `member`). */
  readonly gate: string;
  /** The identity assumed; empty for a gate or the public. */
  readonly userId: string;
  readonly scopes: readonly string[];
  /** The identity's own tenant, when it has one. */
  readonly tenantId?: string;
}

/** An identity the picker offers. */
export interface ViewAsIdentity {
  readonly id: string;
  readonly scopes: readonly string[];
  readonly status?: string;
  readonly tenantId?: string | null;
}

/** What the picker sent, and what it is resolved against. */
export interface ResolveViewAsInput {
  readonly asGate?: string | null;
  readonly asUserId?: string | null;
  readonly identities?: readonly ViewAsIdentity[];
  readonly manifest?: Manifest | null;
}

/**
 * Resolve the picker's choice. `null` is the operator, or a choice that names nobody.
 *
 * @param input - Picker, identities and Manifest
 */
export function resolveViewAs(input: ResolveViewAsInput): ConsoleViewAs | null {
  const asGate = input.asGate?.trim() || null;
  const asUserId = input.asUserId?.trim() || null;

  if (asUserId) {
    const identity = (input.identities ?? []).find(
      (row) => row.id === asUserId && row.status !== "disabled",
    );
    if (!identity) return null;
    const gate = asGate ?? gateForScopes(identity.scopes, input.manifest);
    if (!gate) return null;
    return {
      gate,
      userId: identity.id,
      scopes: [...identity.scopes],
      ...(identity.tenantId ? { tenantId: identity.tenantId } : {}),
    };
  }

  if (!asGate) return null;
  if (asGate === "public") return { gate: "public", userId: "", scopes: [] };
  const declared = input.manifest?.gates?.[asGate];
  if (!declared || declared.kind === "rate" || asGate.startsWith("rate:")) return null;
  const scopes = declared.scopes && declared.scopes.length > 0 ? declared.scopes : [asGate];
  return { gate: asGate, userId: "", scopes: [...scopes] };
}

/** First policy gate the scopes name, then the first one whose roles they name. */
function gateForScopes(
  scopes: readonly string[],
  manifest: Manifest | null | undefined,
): string | null {
  const gates = manifest?.gates ?? {};
  for (const scope of scopes) {
    const gate = gates[scope];
    if (gate && gate.kind !== "rate") return scope;
  }
  for (const scope of scopes) {
    for (const [name, gate] of Object.entries(gates)) {
      if (gate.kind !== "rate" && (gate.roles ?? []).includes(scope)) return name;
    }
  }
  return null;
}
