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
   * The schema's tenancy. `key` is the tenant column; composite tenancy has
   * `strategy: "composite"`, its first column in `key`, and all of them in `keys`.
   */
  readonly tenancy?: {
    readonly strategy?: string;
    readonly key?: string;
    readonly keys?: readonly string[];
    readonly type?: string;
  };
  /** `schema({ session })`: the value `okeSession()` returns. */
  readonly session?: {
    readonly signed?: object;
    readonly handles?: object;
    readonly keys?: () => readonly {
      readonly kid: string;
      readonly ikey: Uint8Array;
      readonly okey: Uint8Array;
    }[];
  };
}

/** Where `access()` keeps the scopes its policies name, on the function it returns. */
export const ACCESS_SCOPES: unique symbol = Symbol.for("oke.access.scopes");

/** Set on the `oke_audit` table of a schema that declares the prune function. */
export const AUDIT_PRUNE: unique symbol = Symbol.for("oke.audit.prune");

/** Set on the `oke_audit` table: the declared names of the tables it records. */
export const AUDIT_TABLES: unique symbol = Symbol.for("oke.audit.tables");

/**
 * The tables a schema's audit log records, by declared name.
 *
 * @param schema - An OKModel `schema()` result
 * @returns `undefined` when the schema has no audit log
 */
export function auditedTablesOf(schema: OkModelSchemaLike): readonly string[] | undefined {
  for (const entry of schema.tables) {
    const tables = (entry as { readonly [AUDIT_TABLES]?: readonly string[] } | null)?.[
      AUDIT_TABLES
    ];
    if (tables !== undefined) return tables;
  }
  return undefined;
}

/**
 * True when the schema's audit log has rows to prune.
 *
 * @param schema - An OKModel `schema()` result
 */
export function prunesAudit(schema: OkModelSchemaLike): boolean {
  return schema.tables.some(
    (entry) => (entry as { readonly [AUDIT_PRUNE]?: true } | null)?.[AUDIT_PRUNE] === true,
  );
}

/** Set on the generated expression of `searchText()`: the fields it reads. */
export const SEARCH_SOURCES: unique symbol = Symbol.for("oke.search.sources");

/** A `searchText()` column that reads a `.hidden()` field. */
export interface HiddenSearchSource {
  readonly table: string;
  readonly column: string;
}

/**
 * The first `searchText()` source that is `.hidden()`, if any.
 *
 * A search finds a row by such a word, and selecting the generated column prints
 * it, so boot refuses the schema.
 *
 * @param schema - An OKModel `schema()` result
 */
export function hiddenSearchSource(schema: OkModelSchemaLike): HiddenSearchSource | undefined {
  for (const entry of schema.tables as readonly {
    readonly name: string;
    readonly columns?: Readonly<
      Record<
        string,
        | {
            readonly state: {
              readonly hidden?: unknown;
              readonly generated?: { readonly build?: { readonly [SEARCH_SOURCES]?: string[] } };
            };
          }
        | undefined
      >
    >;
  }[]) {
    const columns = entry?.columns ?? {};
    for (const column of Object.values(columns)) {
      for (const source of column?.state.generated?.build?.[SEARCH_SOURCES] ?? []) {
        if (columns[source]?.state.hidden) return { table: entry.name, column: source };
      }
    }
  }
  return undefined;
}

/** A table whose policies came from `access()`. */
export interface AccessTable {
  readonly table: string;
  /** Scopes the policies name (`invoices:read`, `invoices:read:own`). */
  readonly scopes: readonly string[];
}

/**
 * The tables of a schema that use `access()`, with the scopes they name.
 *
 * @param schema - An OKModel `schema()` result
 */
export function accessTablesOf(schema: OkModelSchemaLike): AccessTable[] {
  const out: AccessTable[] = [];
  for (const entry of schema.tables as readonly {
    readonly name: string;
    readonly options?: {
      readonly policies?: { readonly [ACCESS_SCOPES]?: readonly string[] };
    };
  }[]) {
    const scopes = entry?.options?.policies?.[ACCESS_SCOPES];
    if (scopes !== undefined) out.push({ table: entry.name, scopes });
  }
  return out;
}

/** The settings `okeSession()` declares. */
export const OKE_SESSION_KEYS = [
  "principal",
  "kind",
  "scopes",
  "surface",
  "actor",
  "request",
] as const;

/**
 * True when the schema carries a signed session with OKE's settings, as
 * `okeSession()` declares it.
 *
 * @param schema - An OKModel `schema()` result
 */
export function hasOkeSession(schema: OkModelSchemaLike): boolean {
  const session = schema.session;
  if (session?.signed === undefined) return false;
  const handles = session.handles ?? {};
  return OKE_SESSION_KEYS.every((key) => key in handles);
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
