/**
 * The five database roles — one per kind of database work.
 *
 * | Role          | URL                     | Does                                              |
 * | ------------- | ----------------------- | ------------------------------------------------- |
 * | `oke_migrate` | `MIGRATE_DATABASE_URL`  | owns the schema, runs DDL (`oke migrate`)         |
 * | `oke_app`     | `DATABASE_URL`          | the runtime: DML only, always under RLS           |
 * | `oke_console` | `CONSOLE_DATABASE_URL`  | the Console's operator tables, and its edits as `oke_app` |
 * | `oke_viewer`  | `VIEWER_DATABASE_URL`   | the Console's reads: `SELECT` only, member of no role |
 * | `oke_vault`   | `VAULT_DATABASE_URL`    | the built-in vault: DML on the vault tables only  |
 *
 * `oke_console` is a member of `oke_app` without inheriting it: it holds the app's
 * rights only inside a transaction that sets the role. The viewer is a login of its
 * own, so no statement it runs can switch to another role.
 *
 * The roles are declared in the app's `okmodel.config.ts` (`roles`) and created
 * by `okm roles apply`. This module holds their names and URL variables, the
 * catalog read that says what a login can do, and the runtime's refusal of a
 * `DATABASE_URL` that is a superuser or owns the tables.
 */

/** The database role each kind of work runs as. */
export const OKE_DB_ROLES = {
  migrate: "oke_migrate",
  app: "oke_app",
  console: "oke_console",
  vault: "oke_vault",
  viewer: "oke_viewer",
} as const;

/** One of the five kinds of database work. */
export type OkeDbRoleKey = keyof typeof OKE_DB_ROLES;

/** The environment variable that holds each role's URL. */
export const OKE_DB_URL_ENV = {
  migrate: "MIGRATE_DATABASE_URL",
  app: "DATABASE_URL",
  console: "CONSOLE_DATABASE_URL",
  vault: "VAULT_DATABASE_URL",
  viewer: "VIEWER_DATABASE_URL",
} as const satisfies Record<OkeDbRoleKey, string>;

/** What a login can do, read from the catalog. */
export interface LoginRole {
  /** `current_user`. */
  readonly name: string;
  readonly superuser: boolean;
  readonly bypassRls: boolean;
  /** Owns at least one table outside the system schemas. */
  readonly ownsTables: boolean;
  /** May create objects in a schema it can see (`CREATE` on a non-system schema). */
  readonly canCreate: boolean;
}

/** What the Console's two logins can do beyond {@link LoginRole}. */
export interface LoginReach {
  /** Roles the login is a member of, however it holds them. */
  readonly memberOf: readonly string[];
  /** Roles whose rights it has without `SET ROLE` (inherited membership). */
  readonly inherits: readonly string[];
  /** May insert, update, delete or truncate a table, or advance a sequence. */
  readonly canWrite: boolean;
}

/** The part of a SQL client {@link readLoginRole} needs (`Bun.SQL`, a driver connection). */
export interface RoleProbeClient {
  unsafe(sql: string): PromiseLike<readonly Record<string, unknown>[]>;
}

/**
 * One statement: the login's attributes, whether it owns a table, and whether it
 * holds `CREATE` on any user schema. Read-only; the catalog is readable by every role.
 */
export const LOGIN_ROLE_SQL = `
SELECT
  r.rolname AS name,
  r.rolsuper AS superuser,
  r.rolbypassrls AS bypass_rls,
  EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relowner = r.oid AND c.relkind IN ('r', 'p')
      AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'
  ) AS owns_tables,
  EXISTS (
    SELECT 1 FROM pg_namespace n
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
      AND has_schema_privilege(r.oid, n.oid, 'CREATE')
  ) AS can_create
FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * Read what the connected login can do.
 *
 * @param client - A connected SQL client
 * @throws when the catalog returns no row for `current_user`
 */
export async function readLoginRole(client: RoleProbeClient): Promise<LoginRole> {
  const [row] = await client.unsafe(LOGIN_ROLE_SQL);
  if (row === undefined) throw new Error("oke db roles: pg_roles has no row for current_user");
  return {
    name: String(row.name),
    superuser: row.superuser === true,
    bypassRls: row.bypass_rls === true,
    ownsTables: row.owns_tables === true,
    canCreate: row.can_create === true,
  };
}

/**
 * One statement: the login's memberships, what it inherits, and whether it can write
 * a table or a sequence of a user schema (directly, through `PUBLIC`, or inherited).
 */
export const LOGIN_REACH_SQL = `
SELECT
  coalesce((SELECT string_agg(g.rolname, ',') FROM pg_roles g
    WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'MEMBER')), '') AS member_of,
  coalesce((SELECT string_agg(g.rolname, ',') FROM pg_roles g
    WHERE g.oid <> r.oid AND pg_has_role(r.oid, g.oid, 'USAGE')), '') AS inherits,
  EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'
      AND CASE
        WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f')
          THEN has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
            OR has_any_column_privilege(r.oid, c.oid, 'INSERT, UPDATE')
        WHEN c.relkind = 'S' THEN has_sequence_privilege(r.oid, c.oid, 'USAGE, UPDATE')
        ELSE false
      END
  ) AS can_write
FROM pg_roles r WHERE r.rolname = current_user`;

/**
 * Read what the connected login reaches: memberships and writes.
 *
 * @param client - A connected SQL client
 * @throws when the catalog returns no row for `current_user`
 */
export async function readLoginReach(client: RoleProbeClient): Promise<LoginReach> {
  const [row] = await client.unsafe(LOGIN_REACH_SQL);
  if (row === undefined) throw new Error("oke db roles: pg_roles has no row for current_user");
  const names = (value: unknown) =>
    String(value ?? "")
      .split(",")
      .filter(Boolean);
  return {
    memberOf: names(row.member_of),
    inherits: names(row.inherits),
    canWrite: row.can_write === true,
  };
}

/**
 * Why a login must not be the runtime's `DATABASE_URL`, or `undefined` when it may.
 * A superuser or a table owner can turn row-level security off; `BYPASSRLS` skips it.
 *
 * @param login - From {@link readLoginRole}
 */
export function appRoleRefusal(login: LoginRole): string | undefined {
  if (login.superuser) return "a superuser";
  if (login.bypassRls) return "a role with BYPASSRLS";
  if (login.ownsTables) return "the owner of the tables";
  return undefined;
}

/**
 * Open one connection with Bun's native client, read the login, close it.
 *
 * @param url - A `postgres://` URL
 */
export async function probeLoginRole(url: string): Promise<LoginRole> {
  return probeWith(url, readLoginRole);
}

/**
 * {@link readLoginReach} on a connection of its own.
 *
 * @param url - A `postgres://` URL
 */
export async function probeLoginReach(url: string): Promise<LoginReach> {
  return probeWith(url, readLoginReach);
}

/** One short connection with Bun's native client. */
async function probeWith<T>(
  url: string,
  read: (client: RoleProbeClient) => Promise<T>,
): Promise<T> {
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 10 });
  try {
    return await read(sql as unknown as RoleProbeClient);
  } finally {
    await sql.close();
  }
}

/** `postgres://` and `postgresql://` URLs — the only ones a role applies to. */
export function isPostgresUrl(url: string): boolean {
  return /^postgres(ql)?:\/\//i.test(url);
}

/**
 * The same database as `adminUrl`, as another login.
 *
 * @param adminUrl - Any URL for the database (host, port, name are kept)
 * @param user - Login role name
 * @param password - Its password
 */
export function urlAs(adminUrl: string, user: string, password: string): string {
  const url = new URL(adminUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

/**
 * Passwords `oke dev` gives the five roles on the local database. Long enough
 * for `okm roles apply`'s password floor; they protect a throwaway local database
 * only, never a deployed one.
 */
export const OKE_DEV_PASSWORDS = {
  migrate: "oke-dev-migrate-password",
  app: "oke-dev-app-password-local",
  console: "oke-dev-console-password",
  vault: "oke-dev-vault-password-local",
  viewer: "oke-dev-viewer-password-local",
} as const satisfies Record<OkeDbRoleKey, string>;

/**
 * The five role URLs for a local database.
 *
 * @param adminUrl - A URL for the database (any login; host, port, name are kept)
 * @param names - Login names (default: the five `oke_*` roles; a suite on a shared server passes its own)
 */
export function devRoleUrls(
  adminUrl: string,
  names: Readonly<Record<OkeDbRoleKey, string>> = OKE_DB_ROLES,
): Record<(typeof OKE_DB_URL_ENV)[OkeDbRoleKey], string> {
  const out = {} as Record<(typeof OKE_DB_URL_ENV)[OkeDbRoleKey], string>;
  for (const key of Object.keys(OKE_DB_ROLES) as OkeDbRoleKey[]) {
    out[OKE_DB_URL_ENV[key]] = urlAs(adminUrl, names[key], OKE_DEV_PASSWORDS[key]);
  }
  return out;
}
