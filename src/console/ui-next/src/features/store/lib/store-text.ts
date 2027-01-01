/**
 * Words of the Store page's view-only lists, refusals, typed writes and view-as.
 */

/** Creates the statement statistics. Only a database administrator may run it. */
export const CREATE_STATEMENT_STATS = "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;";

/** Creates the index advisor. Only a database administrator may run it. */
export const CREATE_INDEX_ADVISOR = "CREATE EXTENSION IF NOT EXISTS index_advisor CASCADE;";

/** The words. */
export const STORE_TEXT = {
  policies: "View only. A policy is declared in the app's schema. Open one to copy its code.",
  extensions: "View only. A database administrator creates and upgrades extensions.",
  openPolicy: "Open policy",
  origin: "Origin",
  declared: "Declared",
  live: "Database only",
  available: "Not installed",
  enabled: "Enabled",
  yes: "Yes",
  no: "No",
  readOnlyHint: "View only · open a row for its details",
  extensionName: "Name",
  extensionSource: "Source",
  code: "OKModel code",
  copyCode: "Copy code",
  codeHelp:
    "Paste it in the table's options in your schema. okm generate writes the migration that applies it.",
  noCode: "No code to copy",
  // One per `NoPolicyCode` in `server/policy-code.ts`.
  noCodeReason: {
    engine: "This is an engine table. okengine/tables declares it.",
    undeclared: "The app's schema does not declare this table.",
    tenancy: "The schema's tenancy writes this policy itself.",
    access: "access() writes this policy from its scopes.",
    permissive:
      "Tenancy by row-level security refuses a permissive policy on a tenant table: it would open rows of other tenants.",
    text: "The expression holds a character that OKModel refuses.",
  } as Readonly<Record<string, string>>,
  catalogError: "Row-level security could not be read",
  // One per `StoreRefusalKind` in `server/store-refusal.ts`.
  refusal: {
    writeScope: "A write needs console:store.sql:write.",
    sqlPglite:
      "The SQL box needs PostgreSQL: PGlite has no login of its own to run a statement on. Browse the table instead.",
    sqlOther:
      "The SQL box runs reads, INSERT, UPDATE, DELETE and MERGE. Change the database in the app's schema and a migration.",
    sqlBatch:
      "Run one statement at a time when one of them writes: each statement commits on its own.",
    sqlTenant: "Select a tenant: a write changes one tenant.",
    sqlTenancy:
      "With column or composite tenancy a typed write changes only a table no tenant owns: any other would change in every tenant. Edit the row in its table instead. Refused:",
    sqlViewAs: "The SQL box writes as you, the operator. Turn view as off to write.",
    sqlEngine: "This is an engine table: the Console only reads it.",
    sqlHidden: "RETURNING could show hidden columns. Run the write without it. Hidden:",
    noDatabase:
      "No database is connected to this store: the Console has the app's Manifest, not a running app.",
  } as Readonly<Record<string, string>>,
  statsMissingTitle: "pg_stat_statements is not installed",
  statsMissing: "A database administrator creates it in this database:",
  advisorMissing: "Index Advisor is not installed. A database administrator creates it:",
  copyStatement: "Copy statement",
  asOperator: "The read is signed as you, the operator. Row policies apply.",
  asPublic: "The read is signed with no user and no scopes.",
  asGate: "The read is signed with this gate's scopes, and no user.",
  asUser: "The read is signed as this user, with their scopes.",
  noSignIn: "This app has no sign-in, so it has no users. Pick a Gate instead.",
  noUsers: "No users found.",
  moreUsers: "More users match. Type to narrow the list.",
  searchUsers: "Search by email, name or id",
  readOnlyBox: "This box only reads: writing needs console:store.sql:write.",
  untraced: "every value masked: this text could not be traced to its columns",
  wouldChange: (rows: number) => `${rows} ${rows === 1 ? "row" : "rows"} would change`,
  changed: (rows: number) => `${rows} ${rows === 1 ? "row" : "rows"} changed`,
  notSaved: "Nothing is saved yet.",
  changedDiffers: (previewed: number) =>
    `Rows changed in between: the preview showed ${previewed}.`,
  noRows: "A row policy, the tenant or the scope can hide the rows.",
  noReturnedRows: "No rows returned. Add RETURNING to see the rows this write changes.",
  apply: "Apply",
  applying: "Applying…",
  discard: "Discard",
  applyTitle: "Apply this write",
  applyDescription: "It changes rows directly. It is not a flow execution.",
  copySql: "Copy SQL",
  copied: "Copied",
  sqlNotRun: "The Console does not run this. Put it in the app's schema and a migration.",
  editableBeforeCopy: "Editable before you copy it",
};

/**
 * The words of a Store failure: this page's own for a refusal it knows, else the server's.
 *
 * @param error - Failure of a Console call
 */
export function storeErrorText(error: {
  readonly code: string;
  readonly message?: string;
  readonly data?: unknown;
}): string {
  const { kind, reason, ref, detail } = (error.data ?? {}) as Readonly<Record<string, unknown>>;
  const known = typeof kind === "string" ? STORE_TEXT.refusal[kind] : undefined;
  if (known !== undefined) return typeof detail === "string" ? `${known} ${detail}` : known;
  const said = [reason, ref, error.message].find((part) => typeof part === "string" && part !== "");
  return (said as string | undefined) ?? error.code;
}
