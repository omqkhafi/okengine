/**
 * Which columns the Console treats as personal. The grid, the SQL box, the audit
 * page, the masked-patch guard and the "PII" badge all ask this one function.
 */
import { piiNameAliases } from "../../elements/store/classify.ts";
import type { ColumnClassification } from "../../manifest/types.ts";

/** What a column can be declared personal by. */
export interface PersonalSource {
  /** SQL table name. */
  readonly table: string;
  /** The key the schema declares the table under, when it differs. */
  readonly declared?: string;
  /** OKModel's column facts: `.sensitive()` is `sensitive: true`. */
  readonly columns?: ReadonlyArray<{ readonly name: string; readonly sensitive?: boolean }>;
  /** The store's `classify` option. */
  readonly classify?:
    | Readonly<Record<string, Readonly<Record<string, ColumnClassification>>>>
    | undefined;
}

/**
 * True when a classification tags a column as personal.
 *
 * @param tags - Classification of one column
 */
export function isPersonalTag(tags: ColumnClassification | undefined): boolean {
  return tags?.pii === true || tags?.sensitive === true;
}

/**
 * The personal columns of one table, each under its SQL and its camel case spelling.
 *
 * @param source - Column facts and `classify`
 */
export function personalColumns(source: PersonalSource): ReadonlySet<string> {
  const out = new Set<string>();
  const add = (column: string) => {
    for (const name of piiNameAliases(column)) out.add(name);
  };
  for (const column of source.columns ?? []) {
    if (column.sensitive === true) add(column.name);
  }
  for (const key of new Set([source.table, source.declared ?? source.table])) {
    for (const [column, tags] of Object.entries(source.classify?.[key] ?? {})) {
      if (isPersonalTag(tags)) add(column);
    }
  }
  return out;
}
