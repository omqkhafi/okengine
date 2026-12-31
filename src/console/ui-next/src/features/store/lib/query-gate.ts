/**
 * Query-console "view as Gate" choices — Operator, public, user, or policy.
 *
 * Gates are OKE authorization, not Postgres `TO` roles. Selecting one signs its user, scopes
 * and tenant into the read.
 */

import type { RlsCatalogGate, RlsGateCatalog } from "./rls-gate-catalog.ts";

/** Card in the query-console Gate picker. */
export type QueryGateMode = "operator" | "public" | "as";

/** One row in the query-console Gate menu. */
export type QueryGateChoice = {
  /** `operator` = default, as the Console operator. Otherwise a Gate name. */
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "operator" | "public" | "policy";
};

/** Policy Gate listed under the As card. */
export type QueryGatePolicyChoice = {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
};

/** App identity listed under the As card. */
export type QueryGateUserChoice = {
  /** Unique per row: a user has one row per tenant they can act in. */
  readonly id: string;
  readonly userId: string;
  readonly tenantId: string | null;
  readonly label: string;
  readonly detail: string;
  /** Policy Gate applied when this user is selected; empty when none fits. */
  readonly gate: string;
};

/** Picker value shared by SQL console, browse, and grid edit. */
export type RlsPickerValue = {
  readonly asGate: string | null;
  readonly asUserId: string | null;
  readonly asTenantId?: string | null;
  /** Shown on the toolbar; kept so a new search does not rename the pick. */
  readonly asUserLabel?: string | null;
};

/** Identity slice used to build As-card user rows. */
export type QueryGateIdentity = {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly status: string;
  readonly scopes: readonly string[];
  readonly tenants: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly scopes: readonly string[];
  }[];
};

/**
 * Card selected for the current `asGate` value.
 *
 * @param asGate - Selected gate name, or null for Operator
 */
export function queryGateMode(asGate: string | null, asUserId?: string | null): QueryGateMode {
  if (asUserId) return "as";
  if (asGate === null || asGate.length === 0) return "operator";
  if (asGate === "public") return "public";
  return "as";
}

/**
 * Build the Gate menu: Operator, public, then policy gates.
 *
 * @param catalog - Manifest + panel catalog
 */
export function queryGateChoices(catalog: RlsGateCatalog): readonly QueryGateChoice[] {
  const publicGate = catalog.gates.find((gate) => gate.kind === "public");
  const policies = catalog.gates.filter((gate) => gate.kind === "policy");
  return [
    {
      id: "operator",
      label: "Operator",
      detail: "Your Console access. The app’s row policies apply.",
      kind: "operator",
    },
    {
      id: "public",
      label: "public",
      detail: publicGate?.description ?? "Intentionally unauthenticated.",
      kind: "public",
    },
    ...policies.map((gate) => ({
      id: gate.name,
      label: gate.name,
      detail: gateChoiceDetail(gate),
      kind: "policy" as const,
    })),
  ];
}

/**
 * Policy gates for the As card (excludes Operator and public).
 *
 * @param catalog - Manifest + panel catalog
 */
export function queryGatePolicyChoices(catalog: RlsGateCatalog): readonly QueryGatePolicyChoice[] {
  return catalog.gates
    .filter((gate) => gate.kind === "policy")
    .map((gate) => ({
      id: gate.name,
      label: gate.name,
      detail: gateChoiceDetail(gate),
    }));
}

/**
 * The app's active users, one row for each place they can act: in each tenant they are
 * a member of, and outside any where the app allows that.
 *
 * @param identities - One page of users
 * @param catalog - Manifest + panel catalog
 * @param tenancy - Whether the app has tenants
 */
export function queryGateUserChoices(
  identities: readonly QueryGateIdentity[],
  catalog: RlsGateCatalog,
  tenancy: "off" | "optional" | "required" = "off",
): readonly QueryGateUserChoice[] {
  const out: QueryGateUserChoice[] = [];
  for (const identity of identities) {
    if (identity.status !== "active") continue;
    const label = identity.name || identity.email;
    const places = [
      ...(tenancy === "required" ? [] : [{ tenantId: null, where: "", scopes: identity.scopes }]),
      ...identity.tenants.map((tenant) => ({
        tenantId: tenant.id,
        where: ` · ${tenant.name} (${tenant.role})`,
        scopes: tenant.scopes,
      })),
    ];
    for (const place of places) {
      out.push({
        id: place.tenantId === null ? identity.id : `${identity.id}@${place.tenantId}`,
        userId: identity.id,
        tenantId: place.tenantId,
        label,
        detail: `${identity.email}${place.where}`,
        gate: policyGateForScopes(place.scopes, catalog) ?? "",
      });
    }
  }
  return out;
}

/**
 * First policy Gate implied by identity scopes (name, then role).
 *
 * @param scopes - Identity scopes
 * @param catalog - Manifest + panel catalog
 */
export function policyGateForScopes(
  scopes: readonly string[],
  catalog: RlsGateCatalog,
): string | null {
  const policies = catalog.gates.filter((gate) => gate.kind === "policy");
  for (const scope of scopes) {
    if (policies.some((gate) => gate.name === scope)) return scope;
  }
  for (const scope of scopes) {
    const viaRole = policies.find((gate) => gate.roles.includes(scope));
    if (viaRole) return viaRole.name;
  }
  return null;
}

/**
 * Filter As-card rows by a case-insensitive query.
 *
 * @param rows - Policy or user choices
 * @param query - Search text
 * @param extra - Extra fields per row (user email already in `detail`)
 */
export function filterQueryGateAsChoices<
  T extends { readonly id: string; readonly label: string; readonly detail: string },
>(
  rows: readonly T[],
  query: string,
  extra: (row: T) => readonly string[] = () => [],
): readonly T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return rows;
  return rows.filter((row) =>
    [row.id, row.label, row.detail, ...extra(row)].some((field) =>
      field.toLowerCase().includes(needle),
    ),
  );
}

/**
 * Toolbar label for the current Gate pick.
 *
 * @param asGate - Selected gate name, or null for Operator
 */
export function queryGateToolbarLabel(
  asGate: string | null,
  asUserId?: string | null,
  userLabel?: string | null,
): string {
  if (asUserId && userLabel) return `User · ${userLabel}`;
  if (asUserId) return `User · ${asUserId}`;
  return asGate && asGate.length > 0 ? `Gate · ${asGate}` : "Gate";
}

/**
 * Request fields for store query / edit / SQL.
 *
 * @param value - Picker bag
 */
export function rlsPickerPayload(value: RlsPickerValue): {
  readonly asGate?: string;
  readonly asUserId?: string;
  readonly asTenantId?: string;
} {
  return {
    ...(value.asGate ? { asGate: value.asGate } : {}),
    ...(value.asUserId ? { asUserId: value.asUserId } : {}),
    ...(value.asUserId && value.asTenantId ? { asTenantId: value.asTenantId } : {}),
  };
}

function gateChoiceDetail(gate: RlsCatalogGate): string {
  if (gate.description) return gate.description;
  if (gate.roles.length > 0) return `Roles ${gate.roles.join(", ")}`;
  if (gate.scopes.length > 0) return gate.scopes.join(" · ");
  return "Policy gate";
}
