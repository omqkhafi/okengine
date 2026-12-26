/**
 * Structured concurrency and retry — plain Promise helpers for `fx`.
 *
 * No generators, no monadic wrapper. Branches are thunks so an AbortController
 * can be installed before work starts. Retry backoff uses non-journaled sleep.
 */

import { parseDurationMs } from "../elements/clock/duration.ts";
import {
  abortableSleep,
  abortError,
  currentAbortSignal,
  isAbortError,
  linkAbort,
  withAbortSignal,
} from "./abort-scope.ts";
import { isJournalSuspend } from "./journal-suspend.ts";
import { isOkmForbidden, isOkmPermanent, isOutcomeUnknown } from "./outcome-unknown.ts";

/** A unit of work started under an abort scope. */
export type FxThunk<T> = () => T | Promise<T>;

/**
 * Retry policy — same shape as the client transport, with duration strings
 * and optional full jitter (no Schedule DSL).
 */
export interface FxRetryOptions {
  /** Extra attempts after the first (default 0). */
  readonly retries?: number;
  /** Initial delay: ms number or duration string (default 50). */
  readonly delay?: number | string;
  /** Multiplier applied after each retry (default 2). */
  readonly backoff?: number;
  /** Full jitter on delay (default true). */
  readonly jitter?: boolean;
  /**
   * Predicate; replaces {@link defaultRetryWhen}, which says what the default stops at.
   * An unknown outcome (OKM1401 / OKM1402 / OKM1403) is never retried, whatever this says.
   */
  readonly when?: (err: unknown) => boolean;
}

/**
 * Default retry filter. Stops at once on abort, a durable-sleep park, an unknown outcome
 * (the write may have happened, so running it again may do it twice), and a database
 * error that gives the same answer every time: OKModel `forbidden`, `invalid`, `not_null`,
 * `check`, `foreign_key`, `unique`, `exclusion`, `not_unique`, `schema_drift` and
 * `read_only`. Everything else is retried, including `serialization`, `deadlock`,
 * `conflict`, `not_found` and any error that is not from OKModel.
 *
 * @param err - Thrown value
 */
export function defaultRetryWhen(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (isJournalSuspend(err)) return false;
  if (isOutcomeUnknown(err)) return false;
  if (isOkmForbidden(err)) return false;
  if (isOkmPermanent(err)) return false;
  return true;
}

/**
 * Resolve a delay option to milliseconds.
 *
 * @param delay - Number or duration string
 * @param fallback - Default ms
 */
export function resolveRetryDelayMs(delay: number | string | undefined, fallback = 50): number {
  if (delay === undefined) return fallback;
  if (typeof delay === "number") return Math.max(0, delay);
  const parsed = parseDurationMs(delay);
  return parsed > 0 ? parsed : fallback;
}

/**
 * Run thunks in parallel; on first rejection abort siblings and rethrow.
 *
 * @param thunks - Work units (not already-started Promises)
 */
export async function fxAll<const T extends readonly unknown[]>(thunks: {
  readonly [K in keyof T]: FxThunk<T[K]>;
}): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const list = thunks as readonly FxThunk<unknown>[];
  if (list.length === 0) {
    return [] as { -readonly [K in keyof T]: Awaited<T[K]> };
  }

  const parent = currentAbortSignal();
  const controllers = list.map(() => new AbortController());
  const unsubs = controllers.map((c) => linkAbort(parent, c));

  let firstError: unknown;
  const results = await Promise.allSettled(
    list.map((thunk, i) =>
      withAbortSignal(controllers[i]!.signal, async () => {
        try {
          return await thunk();
        } catch (err) {
          if (firstError === undefined) {
            firstError = err;
            for (let j = 0; j < controllers.length; j++) {
              if (j !== i) controllers[j]!.abort(err);
            }
          }
          throw err;
        }
      }),
    ),
  );

  for (const unsub of unsubs) unsub();

  if (firstError !== undefined) throw firstError;
  const values: unknown[] = [];
  for (const r of results) {
    if (r.status === "rejected") throw r.reason;
    values.push(r.value);
  }
  return values as { -readonly [K in keyof T]: Awaited<T[K]> };
}

/**
 * Race thunks; the first settle wins and siblings are aborted.
 *
 * @param thunks - Work units
 */
export async function fxRace<T>(thunks: ReadonlyArray<FxThunk<T>>): Promise<T> {
  if (thunks.length === 0) {
    throw new TypeError("fx.race: empty thunk list");
  }

  const parent = currentAbortSignal();
  const controllers = thunks.map(() => new AbortController());
  const unsubs = controllers.map((c) => linkAbort(parent, c));

  return new Promise<T>((resolve, reject) => {
    let done = false;
    const settle = (ok: boolean, value: unknown): void => {
      if (done) return;
      done = true;
      for (const c of controllers) {
        if (!c.signal.aborted) c.abort();
      }
      for (const unsub of unsubs) unsub();
      if (ok) resolve(value as T);
      else reject(value);
    };

    for (let i = 0; i < thunks.length; i++) {
      const thunk = thunks[i]!;
      const ctrl = controllers[i]!;
      void withAbortSignal(ctrl.signal, () => Promise.resolve().then(thunk)).then(
        (value) => settle(true, value),
        (err: unknown) => settle(false, err),
      );
    }
  });
}

/**
 * Scope a resource to a unit of work — `release` runs exactly once when
 * `use` settles or when the ambient abort signal fires, whichever comes
 * first. Uses the same AbortSignal as {@link Fx.signal}; no second
 * cancellation channel.
 *
 * Process-local only: do not journal acquire/release, and do not hold
 * handles across durable park/resume — journal replay returns values and
 * never re-enters step bodies.
 *
 * @param acquire - Open the resource
 * @param release - Cleanup, always run
 * @param use - Work with the resource
 */
export async function fxUsing<A, T>(
  acquire: () => A | Promise<A>,
  release: (resource: A) => void | Promise<void>,
  use: (resource: A) => T | Promise<T>,
): Promise<T> {
  const resource = await acquire();
  const signal = currentAbortSignal();
  let released = false;

  const releaseOnce = async (): Promise<void> => {
    if (released) return;
    released = true;
    await release(resource);
  };

  const onAbort = (): void => {
    void releaseOnce();
  };

  if (signal.aborted) {
    await releaseOnce();
    throw abortError(signal.reason);
  }
  signal.addEventListener("abort", onAbort);

  try {
    return await use(resource);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await releaseOnce();
  }
}

/**
 * Retry a thunk with exponential backoff and optional full jitter.
 *
 * @param fn - Operation
 * @param opts - Retry policy
 */
export async function fxRetry<T>(fn: FxThunk<T>, opts: FxRetryOptions = {}): Promise<T> {
  const retries = Math.max(0, opts.retries ?? 0);
  const backoff = opts.backoff ?? 2;
  const jitter = opts.jitter !== false;
  const when = opts.when ?? defaultRetryWhen;
  let delayMs = resolveRetryDelayMs(opts.delay, 50);
  let attempt = 0;

  for (;;) {
    try {
      return await fn();
    } catch (err) {
      // A custom `when` cannot opt in: an unknown outcome is never run again.
      if (attempt >= retries || isOutcomeUnknown(err) || !when(err)) throw err;
      const wait = jitter ? Math.random() * delayMs : delayMs;
      await abortableSleep(wait, currentAbortSignal());
      delayMs *= backoff;
      attempt += 1;
    }
  }
}
