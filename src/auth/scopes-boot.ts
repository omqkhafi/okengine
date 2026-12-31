/**
 * Boot check for declared scopes — kept apart from the kernel edge graph.
 *
 * Reads the scopes an app declares (gates, Signal and Clock grants, CDC
 * grants) and fails the boot on the first one that is not a scope, names
 * something the app does not have, or sits on the wrong plane.
 */

import type { TeamRoles } from "./team-roles.ts";
import type { GateDecl } from "../elements/gate.ts";
import type { ClockDecl } from "../elements/clock.ts";
import type { SignalDecl } from "../elements/signal.ts";
import type { StoreDecl } from "../elements/store/declare.ts";
import { accessTablesOf, isOkModelSchema } from "../elements/store/okmodel-schema.ts";
import type { Manifest } from "../manifest/types.ts";
import {
  assertDeclaredScopes,
  scopeCatalogOf,
  type DeclaredScope,
  type ScopeCatalog,
} from "./scopes.ts";

/** What {@link assertBootScopes} reads from the boot options. */
export interface BootScopeInput {
  readonly gates?: readonly GateDecl[];
  readonly signals?: readonly SignalDecl[];
  readonly clocks?: readonly ClockDecl[];
  /** `access()` policies on an OKModel schema name scopes too. */
  readonly stores?: readonly StoreDecl[];
  readonly manifest?: Manifest;
  /** `gate.auth.tenant.roles`. */
  readonly tenantRoles?: TeamRoles;
  /** What the app has. Default: derived from the Manifest; without one, grammar and plane only. */
  readonly scopes?: ScopeCatalog;
}

/**
 * Every scope the boot options declare, with where.
 *
 * @param input - Boot options
 */
export function declaredScopesOf(input: BootScopeInput): DeclaredScope[] {
  const out: DeclaredScope[] = [];
  for (const name of input.tenantRoles?.names ?? []) {
    for (const scope of input.tenantRoles!.scopesOf(name)) {
      out.push({ scope, where: `gate.auth.tenant.roles "${name}"`, plane: "user" });
    }
  }
  for (const g of input.gates ?? []) {
    if (g.kind !== "policy") continue;
    for (const scope of g.scopes ?? []) out.push({ scope, where: `gate "${g.name}"` });
  }
  // A Signal or Clock job is `system:<handler>` on the user plane.
  for (const s of input.signals ?? []) {
    for (const scope of s.grants ?? []) {
      out.push({ scope, where: `signal "${s.name}" grants`, plane: "user" });
    }
  }
  for (const c of input.clocks ?? []) {
    for (const scope of c.grants ?? []) {
      out.push({ scope, where: `clock "${c.name}" grants`, plane: "user" });
    }
  }
  for (const s of input.stores ?? []) {
    if (s.facet !== "sql" || !isOkModelSchema(s.schema)) continue;
    for (const { table, scopes } of accessTablesOf(s.schema)) {
      for (const scope of scopes) {
        out.push({ scope, where: `store "${s.name}" table "${table}" access()`, plane: "user" });
      }
    }
  }
  const m = input.manifest;
  for (const [id, flow] of Object.entries(m?.flows ?? {})) {
    const at = flow.source !== undefined ? ` (${flow.source})` : "";
    const plane = flow.plane ?? "user";
    for (const scope of flow.trigger?.cdc?.grants ?? []) {
      out.push({ scope, where: `flow "${id}" changed({ grants })${at}`, plane: "user" });
    }
    // A flow's gates must hold scopes of the flow's own plane.
    for (const gateId of flow.gates ?? []) {
      for (const scope of m?.gates?.[gateId]?.scopes ?? []) {
        out.push({ scope, where: `flow "${id}" gate "${gateId}"${at}`, plane });
      }
    }
  }
  return out;
}

/**
 * Fail the boot on a declared scope that is invalid, unknown, or on the wrong plane.
 *
 * @param input - Boot options
 * @throws OkeError OKE1400, OKE1401, or OKE1402, naming where it was declared
 */
export function assertBootScopes(input: BootScopeInput): void {
  const catalog =
    input.scopes ?? (input.manifest !== undefined ? scopeCatalogOf(input.manifest) : undefined);
  assertDeclaredScopes(declaredScopesOf(input), catalog);
}
