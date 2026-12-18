/**
 * Built-in flow-boundary error codes — HTTP status + payload types.
 *
 * Always-on for `fx.fail` helpers and the typed client. Domain codes
 * (`OutOfStock`, `FlightFull`) stay on the exposure `errors:` bag.
 * No Zod — this module sits on the kernel edge graph.
 */

/** Built-in codes with a fixed HTTP status (not `DatabaseError`). */
export const BUILTIN_ERROR_STATUS = {
  ValidationError: 422,
  Unauthorized: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  ForeignKey: 409,
  UnsupportedMediaType: 415,
  PayloadTooLarge: 413,
  RateLimited: 429,
  AuthRateLimited: 429,
  InvalidQuery: 400,
  AuthFailed: 400,
  InternalError: 500,
  ServiceUnavailable: 503,
  IdempotencyKeyMissing: 400,
  IdempotencyKeyInvalid: 400,
  IdempotencyKeyReused: 422,
  IdempotencyInProgress: 409,
  JournalLeaseBusy: 409,
  OutcomeUnknown: 503,
  OutcomeUnknownUnkeyed: 503,
} as const;

/** Built-in error code (including `DatabaseError`). */
export type BuiltinErrorCode = keyof typeof BUILTIN_ERROR_STATUS | "DatabaseError";

/** `DatabaseError.data.reason` — encoder maps these to HTTP status. */
export type DatabaseErrorReason =
  | "not_null"
  | "check"
  | "invalid"
  | "too_long"
  | "out_of_range"
  | "retryable"
  | "unknown";

/**
 * One `ValidationError` issue — same shape as the validation layer,
 * inlined so this module stays off that graph.
 */
export type BuiltinValidationIssue = {
  readonly message: string;
  readonly path: ReadonlyArray<string | number>;
};

/** Loose identity / constraint bag used by several built-in codes. */
export type BuiltinErrorBag = {
  readonly id?: string;
  readonly key?: string;
  readonly code?: string;
  readonly reason?: string;
  readonly gate?: string;
  readonly constraint?: string;
  readonly table?: string;
  readonly column?: string;
  readonly sqlstate?: string;
  readonly retryAfterMs?: number;
  readonly retryAfter?: number;
  readonly contentType?: string;
  readonly [key: string]: unknown;
};

/**
 * Built-in error code → payload. Client unions this with declared `errors:`.
 */
export type BuiltinErrorMap = {
  readonly ValidationError: { readonly issues: readonly BuiltinValidationIssue[] };
  readonly Unauthorized: BuiltinErrorBag;
  readonly Forbidden: BuiltinErrorBag;
  readonly NotFound: BuiltinErrorBag;
  readonly Conflict: BuiltinErrorBag;
  readonly ForeignKey: BuiltinErrorBag;
  readonly UnsupportedMediaType: BuiltinErrorBag;
  readonly PayloadTooLarge: BuiltinErrorBag;
  readonly RateLimited: { readonly retryAfterMs?: number };
  readonly AuthRateLimited: BuiltinErrorBag;
  readonly InvalidQuery: BuiltinErrorBag;
  readonly AuthFailed: BuiltinErrorBag;
  readonly DatabaseError: {
    readonly reason: DatabaseErrorReason;
    readonly sqlstate?: string;
    readonly constraint?: string;
    readonly table?: string;
    readonly column?: string;
  };
  readonly InternalError: Record<string, never>;
  readonly ServiceUnavailable: { readonly retryAfter?: number };
  readonly IdempotencyKeyMissing: Record<string, never>;
  readonly IdempotencyKeyInvalid: Record<string, never>;
  readonly IdempotencyKeyReused: Record<string, never>;
  readonly IdempotencyInProgress: { readonly retryAfter?: number };
  readonly JournalLeaseBusy: { readonly retryAfter?: number };
  /** The write may or may not have happened. Retry with the same `Idempotency-Key`. */
  readonly OutcomeUnknown: OutcomeUnknownData;
  /** The write may or may not have happened and there is no key: a retry may run it twice. */
  readonly OutcomeUnknownUnkeyed: OutcomeUnknownData;
};

/** `data` of {@link BuiltinErrorMap.OutcomeUnknown} and `OutcomeUnknownUnkeyed`. */
export type OutcomeUnknownData = {
  /** The OKE code of this problem type (1112 keyed, 1113 without a key). */
  readonly oke?: number;
  /** OKModel's code for what was lost: OKM1401, OKM1402 or OKM1403. */
  readonly okm?: string;
};

/**
 * HTTP status for a built-in failure code, or `undefined` for domain codes.
 *
 * A `ValidationError` with a `path_key` issue (a body value for a column the URL
 * names, from OKModel's route shapes) is the caller's malformed request: 400.
 * `DatabaseError` uses `data.reason`: `retryable` → 503, `unknown` / missing
 * → 500, any other reason (`not_null`, `check`, `invalid`, …) → 422.
 *
 * @param code - Failure `error.code`
 * @param data - Failure `error.data` (reason for `DatabaseError`)
 */
export function statusForBuiltinError(code: string, data?: unknown): number | undefined {
  if (code === "ValidationError" && hasPathKeyIssue(data)) return 400;
  if (code === "DatabaseError") {
    const reason = databaseErrorReason(data);
    if (reason === "retryable") return 503;
    if (reason !== undefined && reason !== "unknown") return 422;
    return 500;
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_ERROR_STATUS, code)) {
    return BUILTIN_ERROR_STATUS[code as keyof typeof BUILTIN_ERROR_STATUS];
  }
  return undefined;
}

/**
 * HTTP status for a typed flow failure. Domain codes default to 400.
 *
 * @param code - Failure code
 * @param data - Failure payload
 */
export function httpStatusForFailure(code: string, data?: unknown): number {
  const mapped = statusForBuiltinError(code, data);
  if (mapped !== undefined) return mapped;
  return code.startsWith("OKE") ? 500 : 400;
}

function databaseErrorReason(data: unknown): string | undefined {
  if (data === null || typeof data !== "object") return undefined;
  const reason = (data as { reason?: unknown }).reason;
  return typeof reason === "string" ? reason : undefined;
}

function hasPathKeyIssue(data: unknown): boolean {
  if (data === null || typeof data !== "object") return false;
  const issues = (data as { issues?: unknown }).issues;
  return (
    Array.isArray(issues) &&
    issues.some(
      (issue) =>
        typeof issue === "object" &&
        issue !== null &&
        (issue as { message?: unknown }).message === "path_key",
    )
  );
}
