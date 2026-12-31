/**
 * OKModel's `outcome_unknown` and `unavailable`, read without importing `okmodel`.
 *
 * `outcome_unknown` is OKM1401 (a COMMIT was sent and its reply never arrived),
 * OKM1402 (a single write statement lost its reply) and OKM1403 (the check that
 * asks the server whether the COMMIT landed could not reach it). In every case
 * the write may or may not have happened, so nothing in the engine runs the
 * flow again because of it: not a flow `retry`, not a signal redelivery, not a
 * clock tick, not a durable resume. The caller learns it and decides.
 *
 * `unavailable` is the other half: the statement or the transaction never took
 * effect (the connection was never opened, or it was lost before COMMIT, or the
 * server said the transaction rolled back). It is an ordinary retryable failure.
 *
 * Duck-typed on the brand `OkmError` carries (`Symbol.for("okm.error")`), so the
 * kernel edge graph never loads `okmodel`, and a copy of the package from another
 * install still matches.
 */

import { fail, OKE_ERRORS, type FlowFailure } from "./errors.ts";

/** The brand every `OkmError` carries. */
const OKM_ERROR = Symbol.for("okm.error");

/** Codes OKModel gives an `outcome_unknown` error. */
export type OutcomeUnknownCode = "OKM1401" | "OKM1402" | "OKM1403";

/** How far down `cause` a wrapped error is looked for. */
const CAUSE_DEPTH = 4;

interface OkmShape {
  readonly kind?: unknown;
  readonly code?: unknown;
  readonly cause?: unknown;
}

function isOkm(value: unknown): value is OkmShape {
  return typeof value === "object" && value !== null && Object.hasOwn(value, OKM_ERROR);
}

/**
 * The nearest OKModel error this value is, or wraps as a `cause`: of `kind`, or of any
 * kind when none is given.
 *
 * @param error - Caught value
 * @param kind - OKModel error kind
 */
function findKind(error: unknown, kind?: string): OkmShape | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (isOkm(current) && (kind === undefined || current.kind === kind)) return current;
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * True when the error says a write may or may not have happened (OKM1401,
 * OKM1402, OKM1403). Never retried, at any layer.
 *
 * @param error - Caught value
 */
export function isOutcomeUnknown(error: unknown): boolean {
  return findKind(error, "outcome_unknown") !== undefined;
}

/**
 * The OKM code of an unknown outcome, or `undefined` when the value is not one.
 *
 * @param error - Caught value
 */
export function outcomeUnknownCode(error: unknown): OutcomeUnknownCode | undefined {
  const found = findKind(error, "outcome_unknown");
  if (found === undefined) return undefined;
  return found.code === "OKM1402" || found.code === "OKM1403" ? found.code : "OKM1401";
}

/**
 * True when the error is OKModel's `unavailable`: the work did not happen, so
 * the request may run again.
 *
 * @param error - Caught value
 */
export function isOkmUnavailable(error: unknown): boolean {
  return findKind(error, "unavailable") !== undefined;
}

/**
 * True when the value is an OKModel error with this code (`OKM1131`, …).
 *
 * @param error - Caught value
 * @param code - OKModel code
 */
export function isOkmCode(error: unknown, code: string): boolean {
  return isOkm(error) && error.code === code;
}

/**
 * The failure value for a write whose outcome is unknown.
 *
 * `keyed` is true only when the request holds a claim on its `Idempotency-Key`
 * (so a retry under that key runs the flow again, once). Without one a retry may
 * run the write twice, and the message says so. Both answer 503.
 *
 * @param error - The unknown-outcome error
 * @param keyed - Whether the request holds an idempotency claim
 */
export function outcomeUnknownFailure(error: unknown, keyed: boolean): FlowFailure {
  const okm = outcomeUnknownCode(error) ?? "OKM1401";
  return fail(keyed ? "OutcomeUnknown" : "OutcomeUnknownUnkeyed", {
    oke: (keyed ? OKE_ERRORS.STORE_OUTCOME_UNKNOWN : OKE_ERRORS.STORE_OUTCOME_UNKNOWN_UNKEYED).code,
    okm,
  });
}

/**
 * True when the value is OKModel's `forbidden`: the database refused the statement
 * (SQLSTATE 42501: a missing grant, a row-level-security `WITH CHECK` / `USING`
 * refusal, or a `RETURNING` row the caller may not read), or OKModel refused the
 * session an escape hatch. `OkmError.fieldReason` says which. Running it again
 * gives the same answer.
 *
 * @param error - Caught value
 */
export function isOkmForbidden(error: unknown): boolean {
  return findKind(error, "forbidden") !== undefined && contextRefusalOf(error) === undefined;
}

/**
 * Kinds that answer the same way when the same work runs again. Not OKModel's `retryable`:
 * that is also false for `conflict` (a rerun reads the new version) and `driver` (unknown).
 */
const PERMANENT_KINDS: readonly unknown[] =
  "invalid not_null check foreign_key unique exclusion not_unique schema_drift read_only".split(
    " ",
  );

/**
 * True when the nearest OKModel error in the cause chain is of a kind a rerun does not fix:
 * bad input, a broken constraint, a schema that drifted, or a read-only database.
 * {@link isOkmForbidden} and {@link isOutcomeUnknown} stop a retry on their own.
 *
 * @param error - Caught value
 */
export function isOkmPermanent(error: unknown): boolean {
  return PERMANENT_KINDS.includes(findKind(error)?.kind);
}

/** A refusal of the signed session context: the server's fault, not the caller's. */
export interface ContextRefusal {
  /** `context` (stale or forged) or `key` (signed with a key the database does not hold). */
  readonly reason: "context" | "key";
  /** What OKModel says to do about it. */
  readonly fix: string;
}

/**
 * The refusal of a signed context behind this error, or `undefined`. A `forbidden`
 * with reason `context` or `key` means the app host's clock is off, a
 * `migrate apply` is missing, or a transaction waited past `maxAge`: nothing ran,
 * and the caller did nothing wrong.
 *
 * @param error - Caught value
 */
export function contextRefusalOf(error: unknown): ContextRefusal | undefined {
  const found = findKind(error, "forbidden") as
    | { readonly fieldReason?: unknown; readonly fix?: { readonly summary?: unknown } }
    | undefined;
  const reason = found?.fieldReason;
  if (reason !== "context" && reason !== "key") return undefined;
  const fix = found?.fix?.summary;
  return { reason, fix: typeof fix === "string" ? fix : "" };
}

/**
 * What a request-facing trigger (HTTP, MCP) answers for a thrown OKModel error
 * the engine knows how to place: an unknown outcome is 503 `OutcomeUnknown` /
 * `OutcomeUnknownUnkeyed`, `unavailable` is an ordinary 503 `ServiceUnavailable`,
 * and `forbidden` is 403 `Forbidden` (OKE1116) with no SQL detail. A refused signed
 * context ({@link contextRefusalOf}) is 503 `ServiceUnavailable`: the reason is logged
 * (OKE1123) and the client is told nothing about it. An auth store that could not answer
 * is 503 `ServiceUnavailable` too. Anything else is left to the caller.
 *
 * @param error - Thrown value
 * @param keyed - Whether the request holds an idempotency claim
 */
export function requestFailureOf(error: unknown, keyed: boolean): FlowFailure | undefined {
  if (isOutcomeUnknown(error)) return outcomeUnknownFailure(error, keyed);
  // By name: this graph never imports the auth element.
  if (isOkmUnavailable(error) || (error as Error | null)?.name === "AuthStoreUnavailableError") {
    return fail("ServiceUnavailable", {});
  }
  if (isOkmForbidden(error)) return fail("Forbidden", { oke: OKE_ERRORS.STORE_FORBIDDEN.code });
  const context = contextRefusalOf(error);
  if (context !== undefined) {
    console.error(
      JSON.stringify({
        event: "store.context.refused",
        oke: OKE_ERRORS.STORE_CONTEXT_REFUSED.code,
        reason: context.reason,
        fix: context.fix,
      }),
    );
    return fail("ServiceUnavailable", {});
  }
  return undefined;
}
