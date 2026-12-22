/**
 * `fx.json` results and SSE frames.
 *
 * @module
 */

import { jsonResultBrand, type JsonResult, type JsonStreamResult } from "../json-result.ts";

const sseFrameBrand: unique symbol = Symbol.for("oke.sse.frame");

/** One SSE frame — optional `id:` plus JSON `data:`, or a comment line. */
export interface SseFrame {
  readonly [sseFrameBrand]: true;
  readonly data: unknown;
  readonly id?: string;
  /** Comment body. When set and `data` is undefined, the encoder emits `: comment`. */
  readonly comment?: string;
}

/**
 * Brand a stream chunk so {@link encodeSseStream} can emit `id:`.
 *
 * @param data - JSON payload
 * @param id - Optional SSE id
 */
export function sseFrame(data: unknown, id?: string): SseFrame {
  return id !== undefined ? { [sseFrameBrand]: true, data, id } : { [sseFrameBrand]: true, data };
}

/**
 * SSE comment (`: keepalive`). Keeps a followed run from being idle-closed.
 *
 * @param text - Comment text
 */
export function sseComment(text: string): SseFrame {
  return { [sseFrameBrand]: true, data: undefined, comment: text };
}

/**
 * True when `value` is a branded SSE frame.
 *
 * @param value - Unknown
 */
export function isSseFrame(value: unknown): value is SseFrame {
  return typeof value === "object" && value !== null && (value as SseFrame)[sseFrameBrand] === true;
}

/**
 * Paginated JSON page — `data` is Flow `out`; `meta` is the HTTP pager.
 *
 * Pass this to {@link FxJson.with} instead of splitting the fields.
 */
export type JsonPage<T> = {
  readonly data: T;
  readonly meta: Record<string, unknown>;
};

/**
 * JSON response helpers. `fx.json.create` answers 201; `fx.json.ok` can carry
 * a top-level `meta` (Stripe-style `{ data, meta?, error }`);
 * `fx.json.empty` answers 204.
 * When the exposure declares `out`, the kernel projects the success value onto
 * that schema — `fx.json.create(row)` is enough; no Date→ISO mapper.
 */
export interface FxJson {
  /** 200 — body `{ data: value, meta?, error: null }`. */
  ok<T>(value: T, opts?: { readonly meta?: Record<string, unknown> }): JsonResult<T>;
  /**
   * 201 — body `{ data: value, error: null }`.
   * When the exposure declares `out`, the kernel projects `value` onto that
   * schema (Date → ISO-8601, extra keys stripped) so a store `row` is enough.
   */
  create<T>(value: T): JsonResult<T>;
  /** 204 — no body. */
  empty(): JsonResult<never>;
  /** 200 — body `{ data, meta, error: null }` from a {@link JsonPage}. */
  with<T>(page: JsonPage<T>): JsonResult<T>;
  /** 200 — body `{ data, meta, error: null }` (paginated lists). */
  with<T>(data: T, meta: Record<string, unknown>): JsonResult<T>;
  /**
   * 200 — `text/event-stream` of JSON `data:` frames, then `data: [DONE]`.
   * Pass {@link Fx.stream} or any async iterable of chunks.
   */
  stream(chunks: AsyncIterable<unknown>): JsonStreamResult;
}

/**
 * Build a branded 200 result with required `meta`.
 *
 * @param dataOrPage - Item array, or `{ data, meta }`
 * @param meta - Pager when using the two-arg form
 */
function jsonWith<T>(dataOrPage: T | JsonPage<T>, meta?: Record<string, unknown>): JsonResult<T> {
  if (meta !== undefined) {
    return { [jsonResultBrand]: true, status: 200, value: dataOrPage as T, meta } as JsonResult<T>;
  }
  if (
    typeof dataOrPage !== "object" ||
    dataOrPage === null ||
    !("data" in dataOrPage) ||
    !("meta" in dataOrPage)
  ) {
    throw new TypeError("fx.json.with: pass (data, meta) or ({ data, meta })");
  }
  const page = dataOrPage as JsonPage<T>;
  return {
    [jsonResultBrand]: true,
    status: 200,
    value: page.data,
    meta: page.meta,
  } as JsonResult<T>;
}

/** The `fx.json` helpers. They hold no run state. */
export const fxJson: FxJson = {
  ok<T>(value: T, opts?: { readonly meta?: Record<string, unknown> }): JsonResult<T> {
    return {
      [jsonResultBrand]: true,
      status: 200,
      value,
      ...(opts?.meta !== undefined ? { meta: opts.meta } : {}),
    } as JsonResult<T>;
  },
  create<T>(value: T): JsonResult<T> {
    return { [jsonResultBrand]: true, status: 201, value } as JsonResult<T>;
  },
  empty(): JsonResult<never> {
    return { [jsonResultBrand]: true, status: 204 } as JsonResult<never>;
  },
  with: jsonWith,
  stream(chunks) {
    const carrier = {
      [jsonResultBrand]: true,
      kind: "stream" as const,
      status: 200 as const,
      chunks,
    };
    Object.defineProperty(carrier, "result", {
      enumerable: true,
      get() {
        if (chunks && typeof chunks === "object" && "result" in chunks) {
          return (chunks as { readonly result?: Promise<unknown> }).result;
        }
        return undefined;
      },
    });
    return carrier as JsonStreamResult;
  },
};
