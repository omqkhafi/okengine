/**
 * `okengine/search` — full-text search on an OKModel table, one column that
 * reads Arabic and English.
 *
 * ```ts
 * const articles = table(
 *   "articles",
 *   {
 *     id: t.text().primaryKey(),
 *     title: t.text(),
 *     body: t.text().nullable(),
 *     search: searchText({ title: "A", body: "B" }),
 *   },
 *   { indexes: (c) => [index(c.search).using("gin")] },
 * );
 * export const app = schema({ tables: [articles], searchLanguages: [arabicEnglish] });
 *
 * // in a flow
 * await fx.store(db).articles.find({ search: searchFor(q), limit: 20 });
 * ```
 *
 * Everything here is a plain OKModel value or a pure function: `okm generate`
 * prints the configuration and the generated column, and nothing is added at run
 * time.
 *
 * Its own subpath: it imports `okmodel`, which the kernel and edge graphs never do.
 */
import { sql, t } from "okmodel/pg";
import { searchLanguage, type SearchLanguage } from "okmodel/pg/search";

import { throwOke } from "../../kernel/errors.ts";
import { SEARCH_SOURCES } from "./okmodel-schema.ts";

/** Longest search text {@link searchFor} sends, in characters. */
const MAX_QUERY = 1000;

/** Reciprocal rank fusion's usual constant. */
const FUSE_K = 60;

/**
 * PostgreSQL's `arabic` configuration, with English words going to `english_stem`:
 * one column then stems both languages. List it in `schema({ searchLanguages })`.
 */
export const arabicEnglish: SearchLanguage = searchLanguage("oke_ar_en", {
  copy: "arabic",
  mapping: {
    asciiword: "english_stem",
    asciihword: "english_stem",
    hword_asciipart: "english_stem",
  },
});

/** How much a column counts in the ranking: `"A"` is the most. */
export type SearchWeight = "A" | "B" | "C" | "D";

/** The text search configuration of a column or a query. */
export interface SearchLanguageChoice {
  /**
   * A shipped configuration such as `"english"`, or a `searchLanguage()` value.
   * Default {@link arabicEnglish}.
   */
  readonly language?: string | SearchLanguage;
}

/** A name that can sit inside SQL text: no schema, no quoting. */
const LANGUAGE_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * A nullable generated `tsvector` over text columns of the same table.
 *
 * It is `.sensitive()`, so the Console masks it, and it is left out of default
 * rows like every generated vector. Declare a `gin` index on it. A source must
 * not be `.hidden()`: a search would find its words, so the app refuses to start.
 *
 * @param weights - Field name to weight, in the order the columns are joined
 * @param options - `language`, for an app with one language
 * @returns The column
 * @throws OkeError OKE1127 when `weights` or `language` is not valid. A field the
 *   table does not have is OKModel's OKM1060, when the schema loads.
 */
export function searchText(
  weights: Readonly<Record<string, SearchWeight>>,
  options: SearchLanguageChoice = {},
) {
  const sources = Object.entries(weights);
  if (sources.length === 0) refuse("searchText() needs at least one column");
  for (const [field, weight] of sources) {
    if (!["A", "B", "C", "D"].includes(weight)) {
      refuse(`the weight of "${field}" must be "A", "B", "C" or "D"`);
    }
  }
  const chosen = options.language ?? arabicEnglish;
  const language = typeof chosen === "string" ? chosen : chosen.name;
  if (!LANGUAGE_NAME.test(language)) {
    refuse(`language "${language}" must be a configuration name without a schema`);
  }

  // The configuration has to be text inside the SQL: a generated expression takes
  // no bound value (OKM1060), and a schema-qualified name breaks `okm migrate verify`.
  const open = `setweight(to_tsvector('${language}'::regconfig, coalesce(`;
  const close = ([, weight]: [string, SearchWeight]) => `, '')), '${weight}')`;
  // One literal part before each column and one after the last.
  const strings = [
    open,
    ...sources.slice(0, -1).map((source) => `${close(source)} || ${open}`),
    close(sources.at(-1)!),
  ];
  const template = Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray;

  const build = (columns: Readonly<Record<string, unknown>>) =>
    // Reading a field the table does not have throws in OKModel, with both names.
    sql(template, ...(sources.map(([field]) => columns[field]) as never[]));
  Object.defineProperty(build, SEARCH_SOURCES, { value: sources.map(([field]) => field) });

  return t
    .tsvector()
    .nullable()
    .generated(build as never)
    .sensitive();
}

/** What `find`, `count` and `where` take as `search`. */
export interface SearchFor {
  readonly for: string;
  readonly match: "any-word";
  readonly language: string | SearchLanguage;
}

/**
 * The `search` of a query: rows that hold any of the words, the best first.
 * Operators in `text` are plain text, and text over 1,000 characters is cut.
 *
 * @param text - What the user typed
 * @param options - The `language` the column was built with
 */
export function searchFor(text: string, options: SearchLanguageChoice = {}): SearchFor {
  return {
    // OKModel refuses an empty string (OKM1120); a blank one finds nothing.
    for: cap(text) || " ",
    match: "any-word",
    language: options.language ?? arabicEnglish,
  };
}

/** The first `MAX_QUERY` characters, never half of a surrogate pair. */
function cap(text: string): string {
  if (text.length <= MAX_QUERY) return text;
  return text.slice(0, MAX_QUERY).replace(/[\uD800-\uDBFF]$/, "");
}

/** Options of {@link fuse}. */
export interface FuseOptions {
  /** Larger values flatten the difference between ranks. Default 60. */
  readonly k?: number;
  /** How many ids to return. Default all. */
  readonly limit?: number;
}

/**
 * Reciprocal rank fusion: one order from several ranked lists of ids, such as a
 * word search and a vector search. An id scores `1 / (k + rank)` in each list
 * that holds it. Equal scores keep the order the ids were first seen in.
 *
 * @param lists - Ids, best first, one list per search
 * @param options - `k` and `limit`
 */
export function fuse<Id extends string | number>(
  lists: readonly (readonly Id[])[],
  options: FuseOptions = {},
): Id[] {
  const k = options.k ?? FUSE_K;
  const scores = new Map<Id, number>();
  for (const list of lists) {
    // An id a list repeats counts once, at its best rank.
    [...new Set(list)].forEach((id, rank) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank + 1));
    });
  }
  const ids = [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
  return options.limit === undefined ? ids : ids.slice(0, options.limit);
}

/** @throws OkeError OKE1127 */
function refuse(reason: string): never {
  return throwOke("STORE_SEARCH_INVALID", { reason });
}
