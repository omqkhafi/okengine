/**
 * Schema facts — what the Manifest needs from an OKModel schema.
 *
 * The compiler never executes application code, and OKModel's `describe()`
 * needs the built schema value. So the facts come from outside the compiler:
 * the CLI step runs the schema module in a child process and writes
 * `.oke/schema-facts.json`; in-process paths (boot, `createTestApp`) already
 * hold the value and compute the same facts directly. The compiler reads one
 * or the other.
 *
 * Readers ignore unknown keys, so later steps add per-column flags (hidden,
 * guarded, sensitive) without a version bump. A different `version` is an
 * error that names the CLI that wrote the file.
 *
 * Version 2 adds each table's request-boundary JSON Schemas (`validators`), so
 * a flow whose `in` / `out` come from OKModel's `validators(app)` reads its real
 * schema in the Manifest.
 */

/** Format version this build reads and writes. */
export const SCHEMA_FACTS_VERSION = 2;

/** Facts file, relative to the app root. Generated, never committed. */
export const SCHEMA_FACTS_FILE = ".oke/schema-facts.json";

/** One column, from the catalog `describe()` returns. */
export interface SchemaFactsColumn {
  /** SQL column name. */
  readonly name: string;
  /**
   * The field key the schema declares it under (`projectId` for `project_id`),
   * what OKModel's route shapes, `insert` and `row` name. Present only when it
   * differs from `name`; files from an earlier CLI have none.
   */
  readonly field?: string;
  /** Catalog data type (`bigint`, `text`, `timestamptz`, `varchar(10)`, `text[]`, …). */
  readonly type: string;
  readonly nullable: boolean;
  /** A default expression, an identity, or a generated expression. */
  readonly hasDefault: boolean;
  readonly primaryKey: boolean;
  /**
   * Left out of an ordinary read (`.hidden()`): secrets and credentials.
   * Present only when true. Files from an earlier CLI have no key.
   */
  readonly hidden?: true;
  /**
   * Shows `[redacted]` in logs, errors, plans and spans (`.sensitive()`):
   * personal data. Present only when true. The Manifest tag is `sensitive`.
   */
  readonly sensitive?: true;
}

/** What the database does to the referencing rows when the target row is deleted. */
export type SchemaFactsDeleteAction =
  | "no action"
  | "restrict"
  | "cascade"
  | "set null"
  | "set default";

/**
 * One foreign key, from the catalog. It belongs to the table: `columnTenancy`
 * widens `author -> id` to `(author, tenant_id) -> (id, tenant_id)`.
 */
export interface SchemaFactsForeignKey {
  /** SQL names of this table's columns, in the key's order. */
  readonly columns: readonly string[];
  readonly references: {
    /** PostgreSQL schema of the target. Absent when it is `public`. */
    readonly schema?: string;
    /** SQL name of the target table. */
    readonly table: string;
    /** SQL names of the target's columns, paired with `columns`. */
    readonly columns: readonly string[];
  };
  /** Absent when the schema sets none. */
  readonly onDelete?: SchemaFactsDeleteAction;
}

/** A JSON Schema document, as OKModel's `jsonSchema()` returns it. */
export type SchemaFactsJsonSchema = Readonly<Record<string, unknown>>;

/** JSON Schema target the validator schemas are written for (OKModel's default). */
export const SCHEMA_FACTS_JSON_TARGET = "draft-2020-12";

/**
 * The request boundary of one table: what OKModel's `validators(app).<table>`
 * says for `insert`, `update` and `row`, each from its own `jsonSchema()`.
 * OKE copies these and never derives a rule itself.
 */
export interface SchemaFactsValidators {
  readonly target: typeof SCHEMA_FACTS_JSON_TARGET;
  /** The body of an insert, as the client sends it. Guarded and tenant-key columns are not in it. */
  readonly insert: SchemaFactsJsonSchema;
  /** The patch of an update. Every field is optional. */
  readonly update: SchemaFactsJsonSchema;
  /** The row a read returns. Hidden and sensitive columns are not in it. */
  readonly row: SchemaFactsJsonSchema;
  /**
   * What a field reads as when the path carries it (`key`, `updateBy`, `insertIn`,
   * `scope`), by field key: OKModel's own schema for the field, without its
   * `x-okmodel` mark. A field OKModel does not accept in a path is absent.
   * Files from an earlier CLI have none: the Manifest then keeps `"…"` for a route shape.
   */
  readonly pathFields?: Readonly<Record<string, SchemaFactsJsonSchema>>;
  /**
   * Fields OKModel failed on for a reason other than "not a key or foreign key",
   * by field key: its message. A route shape naming one warns with it in `oke build`.
   */
  readonly pathErrors?: Readonly<Record<string, string>>;
}

/** One table. */
export interface SchemaFactsTable {
  readonly name: string;
  /**
   * The name `table()` declared, which keys the OKModel client. Present only when
   * `schema({ casing })` stores the table under another name.
   */
  readonly declared?: string;
  /** Declared by `okengine/tables`, not by the application. */
  readonly engine: boolean;
  readonly columns: readonly SchemaFactsColumn[];
  /** Absent when the table has none. Files from an earlier CLI have no key. */
  readonly foreignKeys?: readonly SchemaFactsForeignKey[];
  /**
   * The table declares `watch: watch()` and OKModel installed its change trigger
   * (not `watch({ notify: false })`). Present only when true. The store cache
   * follows these wakes for cross-instance invalidation.
   */
  readonly watch?: true;
  /**
   * The table has `access()` policies, all restrictive, and no permissive policy
   * (no tenant policy, no `shared: true`), so it shows no rows. Present only when true.
   */
  readonly noBaseAccess?: true;
  /** Absent for an engine table, and for a table OKModel cannot write schemas for. */
  readonly validators?: SchemaFactsValidators;
}

/** One required extension. */
export interface SchemaFactsExtension {
  readonly name: string;
  /** Why the schema needs it. */
  readonly reason: string;
}

/** The schema module and export the facts describe (CLI step only). */
export interface SchemaFactsSource {
  /** Module path relative to the app root, POSIX separators. */
  readonly path: string;
  /** Export name `okm` picks: the first export that has `tables` and `catalog`. */
  readonly export: string;
}

/** The facts file. */
export interface SchemaFacts {
  readonly version: typeof SCHEMA_FACTS_VERSION;
  /** CLI that wrote the file (`okengine@0.25.0`); named when a version is not readable. */
  readonly generator?: string;
  /** ISO time of the run. */
  readonly generatedAt: string;
  /** Absent for in-process facts, where the schema value is already loaded. */
  readonly source?: SchemaFactsSource;
  /** `describe().catalogHash`: OKModel's SHA-256 (hex) of the catalog document. */
  readonly catalogHash: string;
  /** Lowest PostgreSQL major that supports every feature the schema uses. */
  readonly minPostgres: number;
  readonly extensions: readonly SchemaFactsExtension[];
  readonly tables: readonly SchemaFactsTable[];
}

/**
 * Facts handed to the compiler: from the file, from a loaded schema value, or both.
 * A store the in-process facts name wins; the file serves the stores whose
 * `schema` import resolves to its `source`.
 */
export interface SchemaFactsInput {
  /** From `.oke/schema-facts.json`. */
  readonly file?: SchemaFacts;
  /** From a loaded schema, by `store.sql` name. */
  readonly stores?: Readonly<Record<string, SchemaFacts>>;
}

/** Failure codes of the facts step that mean "this app's schema module is not an OKModel schema". */
const NOT_OKMODEL: ReadonlySet<string> = new Set(["no-config", "no-schema", "no-export"]);

/**
 * Whether a failure of the facts step says the app is not on OKModel (no config,
 * no `schema` path, no OKModel export) rather than that its schema has an error.
 *
 * @param code - Failure code of the facts step
 */
export function isNotOkModelFailure(code: string): boolean {
  return NOT_OKMODEL.has(code);
}
