/**
 * Gates a read can be viewed as — `gate.public`, `gate.policy`, `gate.scope`.
 *
 * Module:Action and Access roles are not Gate kinds.
 */

import { deriveModuleActions } from "../../../../../../elements/gate/permissions.ts";
import type { Manifest } from "../../../../../../manifest/types.ts";

/** Empty Manifest so builtins still appear when the snapshot is missing. */
const EMPTY_MANIFEST: Manifest = { oke: "1.0", app: "" };

/** Reserved `gate.public` sentinel. */
export const RLS_GATE_PUBLIC = "public";

/** How a catalog Gate was declared. */
export type RlsGateVariant = "public" | "policy" | "scope";

/** One declared Gate in the picker (rate gates omitted). */
export type RlsCatalogGate = {
  readonly name: string;
  readonly kind: "policy" | "public";
  /** `gate.public` · `gate.policy` · `gate.scope`. */
  readonly variant: RlsGateVariant;
  readonly description?: string;
  readonly scopes: readonly string[];
  readonly roles: readonly string[];
};

/** Gate catalog of the view-as picker. */
export type RlsGateCatalog = {
  readonly gates: readonly RlsCatalogGate[];
  readonly actions: readonly string[];
  readonly roles: readonly string[];
};

/**
 * Build the Gate catalog from a Manifest snapshot.
 *
 * @param manifest - Current Manifest, or null
 */
export function rlsGateCatalog(manifest: Manifest | null): RlsGateCatalog {
  const source = manifest ?? EMPTY_MANIFEST;
  const gates: RlsCatalogGate[] = [
    {
      name: RLS_GATE_PUBLIC,
      kind: "public",
      variant: "public",
      description: "Intentionally unauthenticated",
      scopes: [],
      roles: [],
    },
  ];

  for (const [name, gate] of Object.entries(source.gates ?? {})) {
    if (gate.kind === "rate" || gate.kind === "all" || name.startsWith("rate:")) continue;
    const scopes = gate.scopes ?? [];
    const roles = gate.roles ?? [];
    if (name === RLS_GATE_PUBLIC) {
      const existing = gates[0];
      if (existing) {
        gates[0] = {
          ...existing,
          description: gate.description ?? existing.description,
          scopes,
          roles,
        };
      }
      continue;
    }
    gates.push({
      name,
      kind: "policy",
      variant: rlsGateVariant({ name, kind: "policy", scopes }),
      ...(gate.description !== undefined ? { description: gate.description } : {}),
      scopes,
      roles,
    });
  }

  const roles = uniqueSorted(gates.flatMap((gate) => [...gate.roles]));
  return {
    gates,
    actions: deriveModuleActions(source),
    roles,
  };
}

/** Live Gates panel slice used to enrich the Manifest catalog. */
export type RlsGatePanelSlice = {
  readonly moduleActions?: readonly string[];
  readonly principals?: readonly {
    readonly kind: string;
    readonly name: string;
  }[];
};

/**
 * Merge Access roles and Module:Action pairs from `GET /console/gates`.
 *
 * @param catalog - Manifest catalog
 * @param panel - Gates panel slice, or null
 */
export function mergeRlsGateCatalog(
  catalog: RlsGateCatalog,
  panel: RlsGatePanelSlice | null,
): RlsGateCatalog {
  if (panel === null) return catalog;
  const roles = uniqueSorted([
    ...catalog.roles,
    ...(panel.principals ?? [])
      .filter((principal) => principal.kind === "role")
      .map((principal) => principal.name),
  ]);
  return {
    ...catalog,
    actions: uniqueSorted([...(panel.moduleActions ?? []), ...catalog.actions]),
    roles,
  };
}

/**
 * `gate.public` · `gate.policy` · `gate.scope` from Manifest fields.
 *
 * @param gate - Catalog row (or a name/kind/scopes slice)
 */
export function rlsGateVariant(gate: {
  readonly name: string;
  readonly kind: "policy" | "public";
  readonly scopes: readonly string[];
}): RlsGateVariant {
  if (gate.kind === "public" || gate.name === RLS_GATE_PUBLIC) return "public";
  if (gate.scopes.length > 0) return "scope";
  return "policy";
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}
