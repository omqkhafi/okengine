/**
 * One page of a list that is read a page at a time, in id order.
 */

/** One page of a list: what to look for, and where the last page ended. */
export interface PageQuery {
  /** Part of an email or a name (any case), or a whole id. */
  readonly search?: string;
  /** The `next` of the page before. */
  readonly after?: string;
  readonly limit: number;
}

/** A page, and where the next one starts. */
export interface Page<T> {
  readonly rows: readonly T[];
  readonly next: string | null;
}

/**
 * Cut `limit` rows out of `limit + 1` read, and say whether more follow.
 *
 * @param rows - At most `limit + 1` rows, in id order
 * @param limit - Page size
 */
export function pageOf<T extends { readonly id: string }>(rows: T[], limit: number): Page<T> {
  const page = rows.slice(0, limit);
  return { rows: page, next: rows.length > limit ? page.at(-1)!.id : null };
}

/**
 * The rows of one page out of an in-memory list.
 *
 * @param all - Every row
 * @param query - Search and page
 * @param said - What a search reads
 */
export function pageInMemory<T extends { readonly id: string }>(
  all: Iterable<T>,
  query: PageQuery,
  said: (row: T) => readonly string[],
): Page<T> {
  const search = query.search?.trim() ?? "";
  const needle = search.toLowerCase();
  const rows = [...all]
    .filter(
      (row) =>
        (query.after === undefined || row.id > query.after) &&
        (search === "" ||
          row.id === search ||
          said(row).some((text) => text.toLowerCase().includes(needle))),
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  return pageOf(rows.slice(0, query.limit + 1), query.limit);
}
