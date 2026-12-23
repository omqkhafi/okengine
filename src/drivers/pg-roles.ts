/**
 * The four database roles — one per kind of database work.
 *
 * | Role          | URL                     | Does                                       |
 * | ------------- | ----------------------- | ------------------------------------------ |
 * | `oke_migrate` | `MIGRATE_DATABASE_URL`  | owns the schema, runs DDL (`oke migrate`)  |
 * | `oke_app`     | `DATABASE_URL`          | the runtime: DML only, always under RLS    |
 * | `oke_console` | `CONSOLE_DATABASE_URL`  | the developer team's data tool: `BYPASSRLS`, no DDL |
 * | `oke_vault`   | `VAULT_DATABASE_URL`    | the built-in vault: DML on the vault tables only    |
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
} as const;

/** One of the four kinds of database work. */
export type OkeDbRoleKey = keyof typeof OKE_DB_ROLES;

/** The environment variable that holds each role's URL. */
export const OKE_DB_URL_ENV = {
  migrate: "MIGRATE_DATABASE_URL",
  app: "DATABASE_URL",
  console: "CONSOLE_DATABASE_URL",
  vault: "VAULT_DATABASE_URL",
} as const satisfies Record<OkeDbRoleKey, string>;

/** Why the Console role has `BYPASSRLS` (`bypassRls` in the OKModel config). */
export const OKE_CONSOLE_BYPASS_REASON = "Console data admin";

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
  const sql = new Bun.SQL(url, { max: 1, connectionTimeout: 10 });
  try {
    return await readLoginRole(sql as unknown as RoleProbeClient);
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
 * Passwords `oke dev` gives the four roles on the local database. Long enough
 * for `okm roles apply`'s password floor; they protect a throwaway local database
 * only, never a deployed one.
 */
export const OKE_DEV_PASSWORDS = {
  migrate: "oke-dev-migrate-password",
  app: "oke-dev-app-password-local",
  console: "oke-dev-console-password",
  vault: "oke-dev-vault-password-local",
} as const satisfies Record<OkeDbRoleKey, string>;

/**
 * The four role URLs for a local database.
 *
 * @param adminUrl - A URL for the database (any login; host, port, name are kept)
 * @param names - Login names (default: the four `oke_*` roles; a suite on a shared server passes its own)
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
