/**
 * `okengine/session-context` — the signed database context of an app.
 *
 * An app declares it once, in its own `schema()`:
 *
 * ```ts
 * export const session = okeSession({
 *   keys: [process.env.OKE_CONTEXT_KEY, process.env.OKE_CONTEXT_KEY_PREVIOUS],
 * });
 * export const app = schema({
 *   tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
 *   session,
 *   tables,
 * });
 * ```
 *
 * OKE reads it from the schema for `connect()`, and signs who the work runs as
 * into every transaction. A policy reads it through `session.handles`. The
 * signing and the database verifier are OKModel's (`okmodel/session`).
 *
 * Its own subpath: it imports `okmodel`, which the kernel and edge graphs never do.
 */
import { sessionSettings, type SignedOptions } from "okmodel/session";

/** Options of {@link okeSession}. */
export interface OkeSessionOptions {
  /**
   * Signing keys of 32 bytes or more, newest first: the first signs, the database
   * accepts every one. The first must be set. A later one that is unset or empty
   * is left out, so `[OKE_CONTEXT_KEY, OKE_CONTEXT_KEY_PREVIOUS]` works outside a
   * rotation.
   */
  readonly keys: readonly (string | undefined)[];
  /** How far the signed time may be from the database's clock. Default `"30s"`. */
  readonly maxAge?: SignedOptions["maxAge"];
}

/**
 * OKModel's signed session with OKE's settings: `principal`, `kind`, `scopes`,
 * `surface`, `actor`, `request`. `unscoped()` and `trusted()` are for `system` and
 * `operator` callers.
 *
 * @param options - Keys and `maxAge`
 * @throws OkmError OKM1709 when the first key is missing or a key is shorter than 32 bytes
 */
export function okeSession(options: OkeSessionOptions) {
  const [current, ...previous] = options.keys;
  return sessionSettings(
    {
      principal: { type: "text" },
      kind: { type: "text" },
      scopes: { type: "text[]" },
      surface: { type: "text" },
      actor: { type: "text" },
      request: { type: "text" },
    },
    {
      signed: {
        keys: [current, ...previous.filter((key) => key !== undefined && key !== "")] as string[],
        maxAge: options.maxAge ?? "30s",
      },
      hatches: { by: "kind", unscoped: ["system", "operator"], trusted: ["system", "operator"] },
    },
  );
}
