/**
 * `fx.live` SSE + Last-Event-ID resume (signals and live reads) — lazy so Store-only `oke()` graphs
 * do not pin `checkLiveResume` / 410 encoding.
 *
 * Do not import `fx.ts` (type or value): that cycle pulls `createFx` into
 * this chunk the same way a static `fx-auth-keys` import would.
 */

import type { LiveConfig } from "../config/index.ts";
import { currentAbortSignal, linkAbort } from "./abort-scope.ts";
import { isDryRun } from "./dry-run.ts";
import type { EffectKind } from "./effects.ts";
import { assertLiveRead, openLiveRead, type LiveRead } from "./live-read.ts";

const jsonResultBrand = Symbol.for("oke.json");
const sseFrameBrand = Symbol.for("oke.sse.frame");

function sseFrame(data: unknown, id?: string): unknown {
  return id !== undefined ? { [sseFrameBrand]: true, data, id } : { [sseFrameBrand]: true, data };
}

/** Minimal bus surface used by {@link createLiveStream}. */
export interface LiveStreamRuntime {
  live(
    name: string,
    opts?: { readonly afterId?: string },
  ): AsyncIterable<{ readonly id: string; readonly payload: unknown }>;
  checkLiveResume(name: string, afterId: string): Promise<void>;
}

/** Capability gate used by {@link createLiveStream}. */
export type LiveStreamGate = <T>(
  kind: EffectKind,
  resource: string,
  body: () => T | Promise<T>,
) => Promise<T>;

/** Options for {@link createLiveStream}. */
export interface CreateLiveStreamOptions {
  readonly name: string;
  readonly afterId?: string;
  readonly match?: (payload: unknown) => boolean;
  readonly gated: LiveStreamGate;
  readonly signalRuntime: LiveStreamRuntime | undefined;
  /** Watch the request's credential; `end` runs when it expires or is revoked. */
  readonly watchPrincipal?: ((end: () => void) => () => void) | undefined;
}

/**
 * SSE carrier from {@link createLiveStream}.
 *
 * Runtime brand is `Symbol.for("oke.json")` — same as `fx.json.stream`.
 * Callers in `fx.ts` assert this onto `JsonStreamResult`.
 */
export interface LiveStreamResult {
  readonly kind: "stream";
  readonly status: 200;
  readonly chunks: AsyncIterable<unknown>;
  ready?: () => Promise<void>;
  finalize?: () => Promise<void>;
  /** Pull one chunk per client read, so a slow client is not buffered for. */
  pull?: true;
  /** The client went away. */
  cancel?: () => void;
}

/** Options for {@link createLiveReadStream}. */
export interface CreateLiveReadStreamOptions {
  /** A table of the scoped `fx.store(db)` client. */
  readonly table: unknown;
  /** What `find` takes, with a `limit`. */
  readonly query: unknown;
  readonly afterId?: string | undefined;
  readonly principal: string | null;
  readonly limits: LiveConfig;
  /** Watch the request's credential; `end` runs when it expires or is revoked. */
  readonly watchPrincipal?: ((end: () => void) => () => void) | undefined;
}

/** SSE comment sent before a live stream closes because the credential no longer holds. */
const AUTH_END = "oke:auth";

/**
 * Build the SSE carrier of a live read: each frame is the whole result
 * `{ rows }`. The watch starts on `ready()` or the first read, so a carrier
 * nobody sends watches nothing. A credential that expires or is revoked ends the
 * stream with a `: oke:auth` comment.
 *
 * @param options - Table, query, resume id, principal, limits
 * @throws OKE1118 for a table without `watch()` or a query without a `limit`
 */
export function createLiveReadStream(options: CreateLiveReadStreamOptions): LiveStreamResult {
  assertLiveRead(options.table, options.query);
  // The request's signal, read while the Flow runs.
  const ambient = currentAbortSignal();
  const read: LiveRead | undefined = isDryRun() ? undefined : openLiveRead(options);
  const local = new AbortController();
  const unlink = linkAbort(ambient, local);
  let revoked = false;
  let unwatch: (() => void) | undefined;
  const cancel = (): void => {
    unlink();
    unwatch?.();
    read?.close();
  };
  const guard = (): void => {
    if (read === undefined || unwatch !== undefined || local.signal.aborted) return;
    unwatch = options.watchPrincipal?.(() => {
      revoked = true;
      read.close();
    });
    // It may have ended the read while registering.
    if (revoked) unwatch?.();
  };
  if (local.signal.aborted) cancel();
  else local.signal.addEventListener("abort", cancel, { once: true });
  const chunks = (async function* () {
    try {
      guard();
      for (;;) {
        const frame = await read?.next();
        if (frame === undefined) {
          if (revoked) yield { [sseFrameBrand]: true, comment: AUTH_END };
          return;
        }
        yield sseFrame(frame.data, frame.id);
      }
    } finally {
      cancel();
    }
  })();
  const carrier: LiveStreamResult = {
    kind: "stream",
    status: 200,
    chunks,
    pull: true,
    cancel,
    ready: async () => {
      await read?.ready();
      guard();
    },
  };
  return Object.assign(carrier, { [jsonResultBrand]: true });
}

/**
 * Build the SSE carrier of a signal stream. A credential that expires or is
 * revoked ends it with a `: oke:auth` comment.
 *
 * @param options - Signal name, cursor, gate, runtime, credential watch
 */
export function createLiveStream(options: CreateLiveStreamOptions): LiveStreamResult {
  const { name, afterId, match, gated, signalRuntime } = options;
  const bind = async (): Promise<boolean> => {
    await gated("read", `signal:${name}`, async () => undefined);
    if (isDryRun()) return false;
    if (!signalRuntime) throw new Error("fx.live requires a bound signal runtime");
    return true;
  };
  const chunks = (async function* () {
    if (!(await bind())) return;
    const ambient = currentAbortSignal();
    const local = new AbortController();
    const unlink = linkAbort(ambient, local);
    const iter = signalRuntime!.live(name, { afterId })[Symbol.asyncIterator]();
    const onAbort = (): void => {
      void iter.return?.();
    };
    local.signal.addEventListener("abort", onAbort, { once: true });
    let revoked = false;
    const unwatch = options.watchPrincipal?.(() => {
      revoked = true;
      onAbort();
    });
    try {
      // `revoked` flips in the watch callback, also while `next` is pending.
      while (!revoked && !local.signal.aborted) {
        const step = await iter.next();
        if (step.done || revoked || local.signal.aborted) break;
        if (match && !match(step.value.payload)) continue;
        yield sseFrame(step.value.payload, step.value.id);
      }
      if (revoked) yield { [sseFrameBrand]: true, comment: AUTH_END };
    } finally {
      unwatch?.();
      local.signal.removeEventListener("abort", onAbort);
      unlink();
      await iter.return?.();
      if (!local.signal.aborted) local.abort();
    }
  })();
  const carrier: LiveStreamResult = {
    kind: "stream",
    status: 200,
    chunks,
    ready: async () => {
      if (afterId && (await bind())) await signalRuntime!.checkLiveResume(name, afterId);
    },
  };
  // Brand at runtime (`isJsonStreamResult`); not on {@link LiveStreamResult}
  // so this file does not import `fx.ts` unique-symbol types (cycle / TS2353).
  return Object.assign(carrier, { [jsonResultBrand]: true });
}

/**
 * Map OKE1210 to HTTP 410 `{ error: { code: "LiveResumeGap" } }`.
 *
 * @param err - Thrown value
 */
export function encodeGap(err: unknown): Response | undefined {
  const o = err as { code?: unknown; params?: { signal?: string; afterId?: string } };
  if (o?.code !== 1210) return;
  return Response.json(
    {
      data: null,
      error: {
        code: "LiveResumeGap",
        data: { signal: o.params?.signal ?? "", afterId: o.params?.afterId ?? "" },
      },
    },
    { status: 410 },
  );
}

/**
 * Map OKE1119 to HTTP 429 `{ error: { code: "RateLimited", data: { oke, scope, max } } }`.
 *
 * @param err - Thrown value
 */
export function encodeLiveLimit(err: unknown): Response | undefined {
  const o = err as { code?: unknown; params?: { scope?: string; max?: string } };
  if (o?.code !== 1119) return;
  return Response.json(
    {
      data: null,
      error: {
        code: "RateLimited",
        data: { oke: 1119, scope: o.params?.scope, max: Number(o.params?.max) },
      },
    },
    { status: 429 },
  );
}

/**
 * Await stream `ready` before the 200 SSE body.
 *
 * @param stream - Live / json.stream carrier
 * @returns 410 (cursor missing) or 429 (live-read limit); otherwise `undefined`
 */
export async function awaitLiveReady(stream: {
  readonly ready?: () => Promise<void>;
  readonly finalize?: () => Promise<void>;
}): Promise<Response | undefined> {
  try {
    await stream.ready?.();
  } catch (err) {
    await stream.finalize?.();
    const refused = encodeGap(err) ?? encodeLiveLimit(err);
    if (refused) return refused;
    throw err;
  }
  return undefined;
}
