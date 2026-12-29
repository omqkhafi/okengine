/**
 * English cause/fix templates for {@link OKE_ERRORS}.
 *
 * Loaded on first read so the kernel edge profile does not carry the
 * strings. Localization still prefers the i18n catalogs when a locale
 * overrides `oke.{code}.cause` / `oke.{code}.fix`.
 */

/** One registry template pair. */
export interface OkeErrorText {
  /** One-line cause template. */
  readonly cause: string;
  /** Suggested fix template. */
  readonly fix: string;
}

/** Keyed by {@link OKE_ERRORS} property name. */
export const OKE_ERROR_TEXT: Readonly<Record<string, OkeErrorText>> = {
  UNDECLARED_READ: {
    cause: 'Flow "{flow}" reads "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.reads.',
  },
  UNDECLARED_WRITE: {
    cause: 'Flow "{flow}" writes "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.writes.',
  },
  UNDECLARED_EMIT: {
    cause: 'Flow "{flow}" emits "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.emits.',
  },
  UNDECLARED_SEND: {
    cause: 'Flow "{flow}" sends "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.sends.',
  },
  UNDECLARED_ASK: {
    cause: 'Flow "{flow}" asks "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.asks.',
  },
  UNDECLARED_SECRET: {
    cause: 'Flow "{flow}" reads secret "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.secrets.',
  },
  UNDECLARED_CALL: {
    cause: 'Flow "{flow}" calls "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.calls.',
  },
  UNDECLARED_FETCH: {
    cause: 'Flow "{flow}" fetches "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.fetches.',
  },
  UNDECLARED_EMBED: {
    cause: 'Flow "{flow}" embeds with "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.embeds.',
  },
  UNDECLARED_DECIDE: {
    cause: 'Flow "{flow}" decides "{resource}" without declaring it.',
    fix: 'Add "{resource}" to this flow\'s effects.decides.',
  },
  NO_EFFECTS_DECLARED: {
    cause: 'Flow "{flow}" has no declared effects and no Manifest to derive them from.{extract}',
    fix:
      "Add explicit `effects` to this flow, or boot with a Manifest (`oke build`) / " +
      "`rootDir` so effects can be derived. If extract failed, ensure `oxc-parser` is " +
      "installed (okengine dependency). dev+compose/prod refuse an open capability token.",
  },
  ADOPT_BARREL_STALE: {
    cause: "src/flows/{unit} exists on disk but adopted no flows — the .adopt() barrel is stale.",
    fix: "Run `oke dev` or `oke build` to regenerate `src/flows/index.ts`.",
  },
  HTTP_PATH_UNRESOLVED: {
    cause: 'Flow "{flow}" bound {method} with no path — the file-tree stamp never ran.',
    fix: 'Put the file under `src/flows/<unit>/` and import `@/flows`, or pass an explicit path to `http.{method}("/…")`.',
  },
  HTTP_ROUTE_DUPLICATE: {
    cause: '{method} {path} is bound twice (flow "{flow}").',
    fix: "Give each HTTP flow a unique method + path.",
  },
  HTTP_FLOW_UNNAMED: {
    cause: "An HTTP flow on {method} {path} has no name.",
    fix: 'Use `flow("unit.export", {…})` or export it from a `src/flows/<unit>/` file so the tree can stamp `unit.export`.',
  },
  LIVE_EXPOSURE_DUPLICATE: {
    cause:
      'Live signal "{signal}" is exposed twice with the same gates ({gates}) and match ({match}).',
    fix: "Use a different gate or path-param filter, or drop the extra route.",
  },
  JOURNAL_STALE_LEASE: {
    cause: 'Journal run "{runId}" rejected a write from an expired lease holder.',
    fix: "Resume the run so the current holder acquires a new lease token. Do not write with a token from a previous holder.",
  },
  JOURNAL_REPLAY_DIVERGENCE: {
    cause: 'Journal run "{runId}" expected {expected} but the code called {actual}.',
    fix: "Keep step names, sleep labels, and effect order stable for in-flight runs. A code change that reorders journal calls cannot resume the old run.",
  },
  JOURNAL_CODE_VERSION: {
    cause: 'Journal run "{runId}" was started on code {expected} and this process is {actual}.',
    fix: "Finish or abandon in-flight runs before deploying a different code version. Do not replay them on the new build.",
  },
  JOURNAL_VALUE_NOT_JSON: {
    cause: "A durable journal entry held a value that is not JSON ({detail}).",
    fix: "Return plain JSON from fx.step. fx.fetch and fx.send must run inside fx.step so the journal can store a JSON snapshot.",
  },
  MCP_TOOL_DUPLICATE: {
    cause: 'MCP tool "{tool}" is bound twice (flow "{flow}").',
    fix: "Give each MCP tool exposure a unique tool name.",
  },
  ORPHAN_EMIT: {
    cause: 'Flow "{flow}" emits signal "{resource}" with no subscriber.',
    fix: "Add `on({resource}, …)` or mark the signal `{ optional: true }`.",
  },
  SIGNAL_SCHEMA: {
    cause: '"{resource}": {detail}',
    fix: "Fix schema payload.",
  },
  DOMAIN_SCHEMA_MISSING: {
    cause: "domain table not found — migrations have not been applied.",
    fix: "run `oke db migrate` against this environment.",
  },
  STORE_CLIENT_REFUSED: {
    cause: 'Flow "{flow}" cannot {action} "{resource}" through fx.store: {reason}.',
    fix: "{fix}",
  },
  STORE_OUTCOME_UNKNOWN: {
    cause: 'Flow "{flow}" lost the reply of a write ({okm}); it may or may not have been applied.',
    fix: "Retry with the same Idempotency-Key: the claim was released, so the flow runs again under it.",
  },
  STORE_OUTCOME_UNKNOWN_UNKEYED: {
    cause:
      'Flow "{flow}" lost the reply of a write ({okm}); it may or may not have been applied, and the request had no Idempotency-Key.',
    fix: "Check whether the write landed before retrying: a retry may run it twice. Send an Idempotency-Key to make the retry safe.",
  },
  STORE_ROLE_REFUSED: {
    cause: "{url} connects as {login}, which is {reason}: row-level security would not hold.",
    fix: "Set {url} to the {app} login (not the owner, a superuser, or BYPASSRLS). Migrations use {migrate}; the Console data tool uses {console}. Create the roles with `okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`).",
  },
  STORE_ENGINE_TABLES_MISSING: {
    cause:
      "{what} needs the engine table(s) {tables}, and the database has no such table. The runtime runs no DDL.",
    fix: "Run the migrations (`oke migrate`, as the migration role) so the engine tables of okengine/tables exist, then start again. Add `okeTables` (and the vault, auth, or Console groups you enable) to your OKModel schema.",
  },
  STORE_CONTEXT_MISSING: {
    cause:
      'store.sql "{store}" has no signed session context, so row-level security on Postgres would not be a tenant boundary: any SQL on the app login can set the tenant itself.',
    fix: 'Pass the signed session to the schema: schema({ session: okeSession({ keys: [process.env.OKE_CONTEXT_KEY] }), … }) with okeSession from "okengine/session-context", then run `oke migrate` with the same keys.',
  },
  STORE_ACCESS_INVALID: {
    cause: 'access("{resource}"): {reason}.',
    fix: 'Pass the signed session of okeSession(), a table resource name, and "any", "own" (with owner) or "open" per command.',
  },
  STORE_AUDIT_INVALID: {
    cause: "audit(): {reason}.",
    fix: 'Pass the signed session of okeSession(), app tables that have a primary key, reveal entries that name a .sensitive() field, and keep as a span ("13 months") or "forever".',
  },
  STORE_SEARCH_INVALID: {
    cause: "searchText(): {reason}.",
    fix: 'Name text columns that are not .hidden(), weigh each "A" to "D", and pass a language without a schema. A .hidden() column must stay out of the search: a match would reveal its words.',
  },
  STORE_CONTEXT_REFUSED: {
    cause: "The database refused the signed session context (reason {reason}).",
    fix: "Reason context: check the clock of the app host against the database host, and that a transaction does not wait for a connection longer than maxAge. Reason key: run `oke migrate` with every key the instances sign with.",
  },
  STORE_FORBIDDEN: {
    cause:
      "The database refused the statement: the login lacks a privilege, or a row-level-security policy refused the row.",
    fix: "Check the table's `grants` and its policies. The request is answered 403 with no SQL detail; the database log names the table.",
  },
  STORE_LIVE_READ_QUERY: {
    cause: "{problem}.",
    fix: "{fix}",
  },
  STORE_SQL_PLACEHOLDERS: {
    cause: "The SQL statement cannot be bound: {problem}.",
    fix: "Write one `?` per value. Write the jsonb key-exists operator as `??` or jsonb_exists(), and do not mix `?` with `$n`.",
  },
  STORE_LIVE_READ_LIMIT: {
    cause: "The {scope} already has {max} open live reads.",
    fix: "Close a live read before opening another, or raise `{key}` in oke.config.ts.",
  },
  STORE_CONSOLE_URL_MISSING: {
    cause:
      "The Console operator store needs {url}, the {console} login, and it is not set. The app login ({app}) has no grant on the Console tables.",
    fix: "Set {url} to the {console} login. `oke dev` creates it and writes it to .env.local; elsewhere `okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`) creates it from okmodel.config.ts. `oke doctor` shows the role URLs.",
  },
  STORE_CONSOLE_VIEWER_URL_MISSING: {
    cause:
      "The Console reads the database as {url}, the {viewer} login, and it is not set. That login can only read.",
    fix: "Set {url} to the {viewer} login, and declare `roles.reporting` in okmodel.config.ts. `oke dev` creates it and writes it to .env.local; elsewhere `okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`) creates it. `oke doctor` shows the role URLs.",
  },
  STORE_VAULT_URL_MISSING: {
    cause:
      "The built-in vault needs {url}, the {vault} login, and it is not set. The app login ({app}) has no grant on the vault tables.",
    fix: "Set {url} to the {vault} login, and declare `roles.vault` in okmodel.config.ts. `oke dev` creates it and writes it to .env.local; elsewhere `okm roles apply --admin-env <NAME> --transfer-schema-ownership` (the flag makes `oke_migrate` the owner of schema `public`) creates it. `oke doctor` shows the role URLs.",
  },
  SCOPE_INVALID: {
    cause: 'The scope "{scope}" at {where} is not valid: {reason}.',
    fix: "Write it as resource:action, resource:action:own, resource.field:action, or console:name[:action]. See /docs/elements/gate/scopes.",
  },
  SCOPE_UNKNOWN: {
    cause: 'The scope "{scope}" at {where} names an unknown {what} "{name}".',
    fix: "Use a resource, field, action, and condition the app has: a store table and its columns, a flow's unit and name, or an operator scope. Fix the spelling or declare the missing one.",
  },
  SCOPE_NOT_HELD: {
    cause: "{where} would grant scopes its grantor does not hold: {scopes}.",
    fix: "Grant only scopes you hold yourself. Ask someone who holds them, or drop them from the request.",
  },
  OAUTH_BINDING_CONFLICT: {
    cause: "Two mcpOauth plugins disagree: {first} and {second}. gate.auth accepts one.",
    fix: "Plug mcpOauth once, or give every install the same issuer and resource.",
  },
  SCOPE_PLANE: {
    cause: 'The scope "{scope}" at {where} breaks the plane rule: {detail}.',
    fix: "Operator scopes (console:…) belong to the operator plane and user scopes to the user plane. Use a scope or role of the plane the work runs on.",
  },
};
