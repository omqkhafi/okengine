/**
 * Attenuation — a derived principal can never exceed its creator.
 *
 * Applies to API keys and `invoke-as` exactly the same way.
 *
 * @see docs/spec/console.md §3.3 · §10.4
 */

import { OKE_ERRORS, OkeError } from "../kernel/errors.ts";
import { covers, scopePlane, ungrantable } from "./scopes.ts";

/** Result of an attenuation check. */
export interface AttenuationResult {
  readonly ok: boolean;
  /** Scopes the creator lacks (empty when ok). */
  readonly excess: readonly string[];
}

/**
 * Expand held scopes against a catalog: every catalog scope a held scope
 * {@link covers} joins the set (`console:*` covers every `console:…` pair).
 *
 * @param held - Raw scopes from the principal / session
 * @param catalog - Manifest-derived Module:Action pairs
 */
export function expandHeldScopes(held: Iterable<string>, catalog: readonly string[]): Set<string> {
  const heldList = [...held];
  const out = new Set<string>(heldList);
  for (const scope of catalog) {
    if (heldList.some((h) => covers(h, scope))) out.add(scope);
  }
  return out;
}

/**
 * Whether `requested` is covered by `creator` scopes — the delegation rule of
 * {@link canGrant}, with the missing scopes named.
 *
 * @param creatorScopes - Creator's scope set
 * @param requestedScopes - Requested scopes for the derived principal
 */
export function attenuateScopes(
  creatorScopes: ReadonlySet<string> | Iterable<string>,
  requestedScopes: Iterable<string>,
): AttenuationResult {
  const excess = ungrantable(creatorScopes, requestedScopes);
  return { ok: excess.length === 0, excess };
}

/**
 * Scopes a principal may grant on a plane — intersection of catalog,
 * plane membership, and {@link attenuateScopes} against the expanded
 * ceiling. Impossibility is taught by absence (console §9.14).
 *
 * @param options - Held scopes, catalog, plane predicate
 */
export function grantableScopes(options: {
  readonly held: Iterable<string>;
  readonly catalog: readonly string[];
  /** Plane of a scope. Default: {@link scopePlane}. */
  readonly planeOf?: (scope: string) => "user" | "operator";
  readonly plane: "user" | "operator";
}): string[] {
  const ceiling = expandHeldScopes(options.held, options.catalog);
  return options.catalog
    .filter((scope) => {
      if ((options.planeOf ?? scopePlane)(scope) !== options.plane) return false;
      return attenuateScopes(ceiling, [scope]).ok;
    })
    .sort((a, b) => a.localeCompare(b));
}

/**
 * The delegation rule at a grant site: throws OKE1403 naming the scopes the grantor lacks.
 * Every place that hands out scopes calls this with the grantor's held scopes
 * ({@link canGrant}), so the refusal is one typed error with one message.
 *
 * @param holder - Scopes the grantor holds
 * @param wanted - Scopes it would grant (a role, a key, an invoke-as)
 * @param where - What is being granted, for the message (`api key`, `role "x"`, `invoke-as`)
 * @throws AttenuationError (an OkeError, OKE1403) when {@link canGrant} is false
 */
export function assertCanGrant(
  holder: ReadonlySet<string> | Iterable<string>,
  wanted: Iterable<string>,
  where = "principal",
): void {
  const excess = ungrantable(holder, wanted);
  if (excess.length > 0) throw new AttenuationError(where, excess);
}

/**
 * Assert attenuation; throw when the key/invoke-as would escalate.
 * Same check as {@link assertCanGrant}.
 *
 * @param creatorScopes - Creator scopes
 * @param requestedScopes - Requested scopes
 * @param label - What is being granted (`api key` / `invoke-as`)
 */
export function assertAttenuated(
  creatorScopes: ReadonlySet<string> | Iterable<string>,
  requestedScopes: Iterable<string>,
  label = "principal",
): void {
  assertCanGrant(creatorScopes, requestedScopes, label);
}

/** Privilege-escalation attempt via role, key, or invoke-as: OKE1403. */
export class AttenuationError extends OkeError {
  readonly excess: readonly string[];

  /**
   * @param where - What was being granted
   * @param excess - Scopes the grantor lacks
   */
  constructor(where: string, excess: readonly string[]) {
    super(OKE_ERRORS.SCOPE_NOT_HELD, { where, scopes: excess.join(", ") });
    this.name = "AttenuationError";
    this.excess = excess;
  }
}
