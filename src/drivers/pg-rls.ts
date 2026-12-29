/**
 * Postgres row-level security — identifiers, `CREATE POLICY` SQL,
 * `store.schema.policy` emit, and Gate identity helpers (`oke.gate` / `oke.user` / `oke.has_scope`).
 */

import { isDuplicateRelation, PG_DDL_LOCK } from "./pg-ddl.ts";

/** Policy command (`FOR`). */
export type SqlPolicyCommand = "ALL" | "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/** Policy behavior (`AS`). */
export type SqlPolicyBehavior = "PERMISSIVE" | "RESTRICTIVE";

/** Fields for `CREATE POLICY`. */
export type SqlPolicySpec = {
  readonly name: string;
  readonly table: string;
  readonly command: SqlPolicyCommand;
  readonly behavior: SqlPolicyBehavior;
  readonly roles: readonly string[];
  readonly using?: string;
  readonly withCheck?: string;
};

/** Fields for `ALTER POLICY` (`TO` / `USING` / `WITH CHECK`). */
export type SqlPolicyAlterSpec = {
  readonly name: string;
  readonly table: string;
  readonly roles?: readonly string[];
  readonly using?: string;
  readonly withCheck?: string;
};

const POLICY_COMMANDS = new Set<string>(["ALL", "SELECT", "INSERT", "UPDATE", "DELETE"]);
const POLICY_BEHAVIORS = new Set<string>(["PERMISSIVE", "RESTRICTIVE"]);

/** Postgres `TO` targets that must not be quoted. */
const SPECIAL_POLICY_ROLES = new Set(["public", "current_role", "current_user", "session_user"]);

/** Drivers that honor `SET LOCAL row_security` + `oke.*` GUCs. */
export const RLS_CONTEXT_DRIVERS = new Set<string>(["postgres", "pglite"]);

/**
 * Non-superuser role the stamp `SET LOCAL ROLE`s into so RLS applies.
 * Table owners and PGlite's `postgres` superuser otherwise bypass policies.
 */
export const OKE_RLS_ROLE = "oke_app";

/** Live Gate principal stamped onto a SQL statement. */
export type RlsIdentity = {
  readonly gate: string;
  readonly userId: string;
  readonly scopes: readonly string[];
  /**
   * When set, the prelude stamps `oke.tenant` (fourth GUC).
   * Omit entirely when tenancy is off so the prelude stays three params.
   */
  readonly tenantId?: string;
};

/**
 * One statement at a time — Bun.SQL `unsafe` / PGlite `query` reject
 * multi-command batches. Safe to run repeatedly.
 */
export const OKE_RLS_HELPER_STATEMENTS: readonly string[] = [
  "CREATE SCHEMA IF NOT EXISTS oke",
  // Schema `oke` holds the engine's tables and these functions, and every statement names it.
  // A login called `oke` must still create the app's unqualified tables in `public`, not in
  // the schema its `"$user"` entry resolves to.
  "SET search_path TO public",
  `DO $oke_search_path$
BEGIN
  EXECUTE 'ALTER ROLE CURRENT_USER SET search_path TO public';
EXCEPTION
  WHEN others THEN NULL;
END
$oke_search_path$`,
  `CREATE OR REPLACE FUNCTION oke.gate() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT current_setting('oke.gate', true) $$`,
  `CREATE OR REPLACE FUNCTION oke.user() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT current_setting('oke.user', true) $$`,
  `CREATE OR REPLACE FUNCTION oke.has_scope(p_scope text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN current_setting('oke.scopes', true) IN ('') THEN false
    ELSE jsonb_exists(current_setting('oke.scopes', true)::jsonb, p_scope)
  END
$$`,
  `CREATE OR REPLACE FUNCTION oke.tenant() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT current_setting('oke.tenant', true) $$`,
  `DO $oke_rls_role$
BEGIN
  CREATE ROLE ${OKE_RLS_ROLE} NOSUPERUSER NOBYPASSRLS NOLOGIN;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$oke_rls_role$`,
  `GRANT USAGE ON SCHEMA public TO ${OKE_RLS_ROLE}`,
  `GRANT USAGE ON SCHEMA oke TO ${OKE_RLS_ROLE}`,
  `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA oke TO ${OKE_RLS_ROLE}`,
  `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${OKE_RLS_ROLE}`,
  `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${OKE_RLS_ROLE}`,
  // The blanket grant above must not reach the vault tables: they are `oke_vault`'s alone.
  `DO $oke_vault_revoke$
DECLARE t regclass;
BEGIN
  FOR t IN SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'oke' AND c.relkind = 'r' AND c.relname IN
      ('oke_vault_secrets', 'oke_vault_keys', 'oke_vault_audit', 'oke_vault_master', 'oke_vault_status')
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE %s FROM ${OKE_RLS_ROLE}', t);
  END LOOP;
END
$oke_vault_revoke$`,
  `GRANT ${OKE_RLS_ROLE} TO CURRENT_USER`,
  `DO $oke_app_search_path$
BEGIN
  EXECUTE 'ALTER ROLE ${OKE_RLS_ROLE} SET search_path TO public';
EXCEPTION
  WHEN others THEN NULL;
END
$oke_app_search_path$`,
];

/**
 * All {@link OKE_RLS_HELPER_STATEMENTS} as one script (PGlite `exec` / `oke db push`).
 */
export const OKE_RLS_HELPER_SQL = `${OKE_RLS_HELPER_STATEMENTS.join(";\n")};`;

/**
 * Enable query telemetry on postgres. Preload is still required
 * (`shared_preload_libraries=pg_stat_statements`). PGlite and Cockroach
 * reject this; callers swallow that failure so the rest of the oke SQL runs.
 */
export const OKE_PG_STAT_STATEMENTS_SQL = "CREATE EXTENSION IF NOT EXISTS pg_stat_statements";

/**
 * Install `oke.*` helpers one statement at a time.
 *
 * `pg_stat_statements` is created first when the engine allows it, so Store
 * performance does not depend on a later manual `CREATE EXTENSION`.
 *
 * Pass `transactional: true` only when `exec` already runs inside a
 * transaction. The advisory lock is then held until that transaction
 * commits, and a statement Postgres rejects is rolled back to a savepoint
 * so the rest of the install still runs. Two processes can both reach
 * `CREATE OR REPLACE FUNCTION` / `GRANT` otherwise, and Postgres fails the
 * loser with `tuple concurrently updated`.
 *
 * @param exec - Statement runner
 * @param options - Set `transactional` when `exec` is already inside `BEGIN`
 */
export async function installOkeRlsHelpers(
  exec: (sql: string) => Promise<unknown>,
  options?: { readonly transactional?: boolean },
): Promise<void> {
  const transactional = options?.transactional === true;
  // Engines without advisory locks (PGlite) install without the cross-process lock.
  await execTolerant(
    exec,
    `SELECT pg_advisory_xact_lock(${PG_DDL_LOCK.rlsHelpers})`,
    () => true,
    transactional,
  );
  // Not preloaded, or this engine has no pg_stat_statements (pglite, cockroach).
  await execTolerant(exec, OKE_PG_STAT_STATEMENTS_SQL, () => true, transactional);
  for (const stmt of OKE_RLS_HELPER_STATEMENTS) {
    await execTolerant(exec, stmt, isDuplicateRelation, transactional);
  }
}

let rlsSavepointSeq = 0;

/**
 * Run one install statement. Inside a transaction, wrap it in a savepoint so
 * a rejected statement does not abort the rest. Outside a transaction, a
 * caught error does not abort anything.
 *
 * @param exec - Statement runner
 * @param statement - SQL to run
 * @param accept - True when the error should be ignored
 * @param transactional - `exec` is already inside `BEGIN`
 */
async function execTolerant(
  exec: (sql: string) => Promise<unknown>,
  statement: string,
  accept: (err: unknown) => boolean,
  transactional: boolean,
): Promise<void> {
  if (!transactional) {
    try {
      await exec(statement);
    } catch (err) {
      if (!accept(err)) throw err;
    }
    return;
  }
  const name = `oke_rls_${rlsSavepointSeq++}`;
  await exec(`SAVEPOINT ${name}`);
  try {
    await exec(statement);
    await exec(`RELEASE SAVEPOINT ${name}`);
  } catch (err) {
    try {
      await exec(`ROLLBACK TO SAVEPOINT ${name}`);
    } catch {
      // The transaction is already aborted.
    }
    if (!accept(err)) throw err;
  }
}

/**
 * Quote a Postgres identifier (`"`), stripping embedded quotes.
 *
 * @param name - Identifier
 */
export function quotePgIdent(name: string): string {
  return `"${name.replaceAll('"', "")}"`;
}

/**
 * Quote a table reference, `table` or `schema.table`.
 *
 * @param table - Table, optionally schema-qualified
 */
export function quotePgTable(table: string): string {
  return table.split(".").map(quotePgIdent).join(".");
}

/**
 * True when `table` is `name` or `schema.name`, each a simple identifier.
 *
 * @param table - Table reference
 */
export function isPgTableRef(table: string): boolean {
  const parts = table.split(".");
  return parts.length <= 2 && parts.every(isPgIdent);
}

/**
 * True when `name` is a simple SQL identifier.
 *
 * @param name - Table or role
 */
export function isPgIdent(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(name);
}

/**
 * True when `name` is a safe policy name (spaces allowed).
 *
 * @param name - Policy name
 */
export function isPgPolicyName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_ -]{0,62}$/.test(name);
}

/**
 * True when `expr` is a single SQL expression (no statement stacking).
 *
 * @param expr - USING / WITH CHECK body
 */
export function isSafePolicyExpr(expr: string): boolean {
  const t = expr.trim();
  return t.length > 0 && t.length <= 2000 && !/;/.test(t) && !/--/.test(t) && !/\/\*/.test(t);
}

/**
 * Parse a policy command token.
 *
 * @param value - Raw command
 */
export function parseSqlPolicyCommand(value: unknown): SqlPolicyCommand | null {
  if (typeof value !== "string") return null;
  const u = value.trim().toUpperCase();
  return POLICY_COMMANDS.has(u) ? (u as SqlPolicyCommand) : null;
}

/**
 * Parse a policy behavior token.
 *
 * @param value - Raw behavior
 */
export function parseSqlPolicyBehavior(value: unknown): SqlPolicyBehavior | null {
  if (typeof value !== "string") return null;
  const u = value.trim().toUpperCase();
  return POLICY_BEHAVIORS.has(u) ? (u as SqlPolicyBehavior) : null;
}

/**
 * Split a roles field into identifiers (`public` allowed).
 *
 * @param raw - Comma-separated roles
 */
export function parseSqlPolicyRoles(raw: string): readonly string[] | null {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return ["public"];
  for (const part of parts) {
    if (!isPolicyRoleName(part)) return null;
  }
  return parts;
}

/**
 * True when `name` is `public`, a special role, or a simple identifier.
 *
 * @param name - Role token
 */
export function isPolicyRoleName(name: string): boolean {
  return SPECIAL_POLICY_ROLES.has(name.toLowerCase()) || isPgIdent(name);
}

/**
 * Format a `TO` role — special names stay unquoted.
 *
 * @param role - Role token
 */
export function formatPolicyRole(role: string): string {
  return SPECIAL_POLICY_ROLES.has(role.toLowerCase()) ? role.toLowerCase() : quotePgIdent(role);
}

/**
 * JSON text stored in `oke.scopes` (sorted unique).
 *
 * @param scopes - Scope strings
 */
export function rlsScopesJson(scopes: readonly string[]): string {
  return JSON.stringify([...new Set(scopes)].sort());
}

/**
 * `CREATE POLICY` from a validated spec.
 *
 * @param spec - Policy fields
 */
export function buildCreatePolicySql(spec: SqlPolicySpec): string {
  const roles =
    spec.roles.length === 0
      ? "public"
      : spec.roles.map((role) => formatPolicyRole(role)).join(", ");
  let text = `CREATE POLICY ${quotePgIdent(spec.name)} ON ${quotePgTable(spec.table)} AS ${spec.behavior} FOR ${spec.command} TO ${roles}`;
  if (spec.using !== undefined && spec.using.trim() !== "") {
    text += ` USING (${spec.using.trim()})`;
  }
  if (spec.withCheck !== undefined && spec.withCheck.trim() !== "") {
    text += ` WITH CHECK (${spec.withCheck.trim()})`;
  }
  return text;
}

/**
 * `DROP POLICY` for a named policy on a table.
 *
 * @param name - Policy name
 * @param table - Table name
 */
export function buildDropPolicySql(name: string, table: string): string {
  return `DROP POLICY IF EXISTS ${quotePgIdent(name)} ON ${quotePgTable(table)}`;
}

/**
 * `ALTER POLICY` for roles / USING / WITH CHECK.
 * Command and `AS` require DROP + CREATE.
 *
 * @param spec - Policy identity plus at least one clause
 */
export function buildAlterPolicySql(spec: SqlPolicyAlterSpec): string {
  if (!isPgPolicyName(spec.name)) throw new Error(`invalid policy name "${spec.name}"`);
  if (!isPgTableRef(spec.table)) throw new Error(`invalid table name "${spec.table}"`);
  const parts: string[] = [
    `ALTER POLICY ${quotePgIdent(spec.name)} ON ${quotePgTable(spec.table)}`,
  ];
  if (spec.roles !== undefined) {
    const roles =
      spec.roles.length === 0
        ? "public"
        : spec.roles.map((role) => formatPolicyRole(role)).join(", ");
    parts.push(`TO ${roles}`);
  }
  if (spec.using !== undefined && spec.using.trim() !== "") {
    if (!isSafePolicyExpr(spec.using)) throw new Error("invalid USING expression");
    parts.push(`USING (${spec.using.trim()})`);
  }
  if (spec.withCheck !== undefined && spec.withCheck.trim() !== "") {
    if (!isSafePolicyExpr(spec.withCheck)) throw new Error("invalid WITH CHECK expression");
    parts.push(`WITH CHECK (${spec.withCheck.trim()})`);
  }
  if (parts.length === 1) throw new Error("policy alter needs TO, USING, or WITH CHECK");
  return parts.join(" ");
}

/**
 * Enable or disable RLS on a table.
 *
 * @param table - Table name
 * @param enabled - Desired state
 */
export function buildRowSecuritySql(table: string, enabled: boolean): string {
  const verb = enabled ? "ENABLE" : "DISABLE";
  return `ALTER TABLE ${quotePgTable(table)} ${verb} ROW LEVEL SECURITY`;
}

/**
 * Validate a spec and return it, or throw.
 *
 * @param raw - Untrusted patch fields
 */
export function parseSqlPolicySpec(raw: Readonly<Record<string, unknown>>): SqlPolicySpec {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const table = typeof raw.table === "string" ? raw.table.trim() : "";
  if (!isPgPolicyName(name)) throw new Error(`invalid policy name "${name}"`);
  if (!isPgTableRef(table)) throw new Error(`invalid table name "${table}"`);
  const command = parseSqlPolicyCommand(raw.command) ?? parseSqlPolicyCommand(raw.for) ?? "SELECT";
  const behavior = parseSqlPolicyBehavior(raw.behavior ?? raw.permissive ?? raw.as) ?? "PERMISSIVE";
  const rolesRaw = rolesField(raw.roles ?? raw.to);
  const roles = parseSqlPolicyRoles(rolesRaw);
  if (!roles) throw new Error("invalid policy roles");
  const using = typeof raw.using === "string" ? raw.using.trim() : "";
  const withCheckRaw = raw.withCheck ?? raw.with_check;
  const withCheck = typeof withCheckRaw === "string" ? withCheckRaw.trim() : "";
  if (using !== "" && !isSafePolicyExpr(using)) throw new Error("invalid USING expression");
  if (withCheck !== "" && !isSafePolicyExpr(withCheck)) {
    throw new Error("invalid WITH CHECK expression");
  }
  if (using === "" && withCheck === "") {
    throw new Error("policy needs USING or WITH CHECK");
  }
  return {
    name,
    table,
    command,
    behavior,
    roles,
    ...(using !== "" ? { using } : {}),
    ...(withCheck !== "" ? { withCheck } : {}),
  };
}

/**
 * Row id for a policy in the Console catalog: `table:name`, or `schema.table:name` for a
 * table outside `public`.
 */
export function sqlPolicyRowId(table: string, name: string): string {
  return `${table}:${name}`;
}

/**
 * Split a catalog row id into table + policy name.
 *
 * @param id - `table:name`
 */
export function parseSqlPolicyRowId(id: string): { readonly table: string; readonly name: string } {
  const cut = id.indexOf(":");
  if (cut <= 0 || cut === id.length - 1) {
    throw new Error(`invalid policy id "${id}"`);
  }
  return { table: id.slice(0, cut), name: id.slice(cut + 1) };
}

function rolesField(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.filter((part): part is string => typeof part === "string").join(", ");
  }
  return "public";
}

/**
 * `store.schema.policy(...)` source for Console copy-as-code.
 *
 * @param spec - Validated policy
 */
export function emitStoreSchemaPolicySource(spec: SqlPolicySpec): string {
  const to =
    spec.roles.length === 1
      ? JSON.stringify(formatEmitRole(spec.roles[0]!))
      : `[${spec.roles.map((role) => JSON.stringify(formatEmitRole(role))).join(", ")}]`;
  const lines = [
    `store.schema.policy(${JSON.stringify(spec.name)}, {`,
    `  as: ${JSON.stringify(spec.behavior.toLowerCase())},`,
    `  to: ${to},`,
    `  for: ${JSON.stringify(spec.command.toLowerCase())},`,
  ];
  if (spec.using !== undefined && spec.using.trim() !== "") {
    lines.push(`  using: ${JSON.stringify(spec.using.trim())},`);
  }
  if (spec.withCheck !== undefined && spec.withCheck.trim() !== "") {
    lines.push(`  withCheck: ${JSON.stringify(spec.withCheck.trim())},`);
  }
  lines.push(`})`);
  return lines.join("\n");
}

function formatEmitRole(role: string): string {
  return SPECIAL_POLICY_ROLES.has(role.toLowerCase()) ? role.toLowerCase() : role;
}

/** One statement in the RLS identity prelude (never a multi-command batch). */
export type RlsPreludeStatement = {
  readonly sql: string;
  readonly params?: readonly string[];
};

/**
 * Per-statement identity frame (no user SQL, no `BEGIN`).
 *
 * The caller pins these to one backend connection via `SqlConnection.transaction`.
 * PGlite's `query` path is prepared statements and rejects `BEGIN; SET; SELECT`
 * as one script.
 *
 * @param identity - Gate principal
 */
export function buildRlsIdentityPreludeSql(identity: RlsIdentity): readonly RlsPreludeStatement[] {
  const configs = [
    "set_config('oke.gate', ?, true)",
    "set_config('oke.user', ?, true)",
    "set_config('oke.scopes', ?, true)",
  ];
  const params: string[] = [identity.gate, identity.userId, rlsScopesJson(identity.scopes)];
  if (identity.tenantId !== undefined) {
    configs.push("set_config('oke.tenant', ?, true)");
    params.push(identity.tenantId);
  }
  return [
    { sql: `SET LOCAL ROLE ${OKE_RLS_ROLE}` },
    { sql: "SET LOCAL row_security = on" },
    {
      sql: `SELECT ${configs.join(", ")}`,
      params,
    },
  ];
}

export { buildRowPassesProbe, ROW_PASSES_POLICIES_STATEMENTS } from "./pg-rls-row-passes.ts";
