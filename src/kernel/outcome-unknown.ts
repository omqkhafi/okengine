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
 * The OKModel error of `kind` this value is, or wraps as a `cause`.
 *
 * @param error - Caught value
 * @param kind - OKModel error kind
 */
function findKind(error: unknown, kind: string): OkmShape | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (isOkm(current) && current.kind === kind) return current;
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
 * True when the database refused the statement for lack of a privilege or a row
 * policy: an OKModel error carrying SQLSTATE 42501 (a missing grant, or a
 * row-level-security `WITH CHECK` / `USING` refusal).
 *
 * This reads the SQLSTATE because OKModel 0.12.2 gives such an error no typed kind
 * of its own. It switches to OKModel's typed `forbidden` kind when OKM 0.12.3
 * ships: replace the SQLSTATE test with `findKind(error, "forbidden")`, and
 * nothing else changes.
 *
 * @param error - Caught value
 */
export function isOkmForbidden(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    if (isOkm(current) && (current as { readonly sqlstate?: unknown }).sqlstate === "42501") {
      return true;
    }
    if (typeof current !== "object" || current === null) return false;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

/**
 * What a request-facing trigger (HTTP, MCP) answers for a thrown OKModel error
 * the engine knows how to place: an unknown outcome is 503 `OutcomeUnknown` /
 * `OutcomeUnknownUnkeyed`, `unavailable` is an ordinary 503 `ServiceUnavailable`,
 * and a privilege or row-policy refusal (SQLSTATE 42501) is 403 `Forbidden`
 * (OKE1116) with no SQL detail. Anything else is left to the caller.
 *
 * @param error - Thrown value
 * @param keyed - Whether the request holds an idempotency claim
 */
export function requestFailureOf(error: unknown, keyed: boolean): FlowFailure | undefined {
  if (isOutcomeUnknown(error)) return outcomeUnknownFailure(error, keyed);
  if (isOkmUnavailable(error)) return fail("ServiceUnavailable", {});
  if (isOkmForbidden(error)) return fail("Forbidden", { oke: OKE_ERRORS.STORE_FORBIDDEN.code });
  return undefined;
}
