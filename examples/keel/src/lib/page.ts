/**
 * Keyset list pages over the OKModel client — the glue between a route's
 * `shapes.<table>.filters(spec)` input and `table.page(...)`.
 *
 * A list route reads its request with OKModel's `filters(spec)`: the allowed
 * columns and operators, `sort`, `limit`, `after`. `parse` turns the same spec
 * into `where` and `orderBy`; `page` returns `{ items, next }`, and the route
 * answers `{ data, meta }` with Keel's {@link CursorMeta}.
 */

import type { CursorMeta } from "./http.ts";

/** Default page size when the request names none. */
export const DEFAULT_PAGE_SIZE = 25;

/** What a parsed `filters(spec)` request holds. */
export type ParsedList = {
  readonly where: Readonly<Record<string, unknown>>;
  readonly orderBy?: Readonly<Record<string, "asc" | "desc">> | undefined;
};

/** The request keys `filters(spec)` leaves for the page call. */
export type ListRequest = {
  readonly limit?: number | undefined;
  readonly after?: string | null | undefined;
};

/** `{ data, meta }` for `fx.json.with`. */
export type ListResponse<Row> = { readonly data: Row[]; readonly meta: CursorMeta };

/**
 * One keyset page as a list response.
 *
 * @param page - What `table.page(...)` resolved
 * @param limit - The page size the call used
 */
export function listResponse<Row>(
  page: { readonly items: readonly Row[]; readonly next?: string | null | undefined },
  limit: number,
): ListResponse<Row> {
  const next = page.next ?? null;
  return {
    data: [...page.items],
    meta: { mode: "cursor", limit, next: next === null ? null : { cursor: next }, prev: null },
  };
}

/**
 * The page size for a request.
 *
 * @param input - Request with an optional `limit`
 */
export function pageSize(input: ListRequest): number {
  return input.limit ?? DEFAULT_PAGE_SIZE;
}
