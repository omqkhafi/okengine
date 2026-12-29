/**
 * Principal — the context part.
 *
 * The signed context of an OKModel store ({@link sessionValuesOf}). Reads only
 * a {@link Principal}.
 */

import {
  ANONYMOUS,
  type Principal,
  type PrincipalKind,
  type PrincipalSurface,
} from "./principal.ts";

/** The values `db.with()` takes for an `okeSession()` schema. */
export type SessionPrincipalValues = {
  readonly principal?: string;
  readonly kind: PrincipalKind | "anonymous";
  readonly scopes: readonly string[];
  readonly surface: PrincipalSurface;
  readonly actor?: string;
  readonly request?: string;
};

/**
 * What the signed context says about a Principal.
 *
 * A caller who never authenticated is its own kind, `anonymous`: it has no
 * `principal` value, so an owner policy matches no row, and no hatch.
 *
 * @param principal - Identity of the work
 */
export function sessionValuesOf(principal: Principal): SessionPrincipalValues {
  const anonymous = principal.kind === "user" && principal.id === ANONYMOUS;
  return {
    ...(anonymous ? {} : { principal: principal.id }),
    kind: anonymous ? "anonymous" : principal.kind,
    // A `console:` scope is an operator's. Row policies trust it, so no other kind is signed with one.
    scopes:
      principal.kind === "operator"
        ? principal.scopes
        : principal.scopes.filter((scope) => !scope.startsWith("console:")),
    surface: principal.surface,
    ...(principal.actor !== undefined ? { actor: principal.actor } : {}),
    ...(principal.request !== "" ? { request: principal.request } : {}),
  };
}
