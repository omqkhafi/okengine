/**
 * Structural check for an OKModel `schema()` value.
 *
 * `store.sql` accepts either the old table record or an OKModel schema. The
 * check reads shape only, so the kernel and edge graphs never import `okmodel`.
 */

/** What `store.sql` reads from an OKModel `schema()` result. */
export interface OkModelSchemaLike {
  readonly catalog: object;
  readonly model: object;
  readonly tables: readonly unknown[];
  readonly types: "emitted" | "inferred";
  /**
   * The schema's tenancy. `key` is the tenant column of column and RLS tenancy,
   * and the list of columns of composite tenancy.
   */
  readonly tenancy?: {
    readonly strategy?: string;
    readonly key?: string | readonly string[];
    readonly type?: string;
  };
}

/**
 * True when `value` is the result of OKModel's `schema()`.
 *
 * @param value - The `schema` option of a `store.sql` declaration
 */
export function isOkModelSchema(value: unknown): value is OkModelSchemaLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.tables) &&
    typeof candidate.catalog === "object" &&
    candidate.catalog !== null &&
    typeof candidate.model === "object" &&
    candidate.model !== null &&
    (candidate.types === "emitted" || candidate.types === "inferred")
  );
}
