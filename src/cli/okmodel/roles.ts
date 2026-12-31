/**
 * `oke dev` makes the five database roles on the local database.
 *
 * It runs the app's own `okm roles apply` (the roles are declared in
 * `okmodel.config.ts`), as the compose database's admin login, with fixed dev
 * passwords in the five role URLs. `okm roles apply` creates a missing role, leaves
 * an existing one and its password alone, and moves the schema to `oke_migrate`, so a
 * second run does nothing. It does not take `BYPASSRLS` away (OKM1914) and moves no schema
 * another login owns, so a database made by an earlier release gets those two statements
 * here, on the admin connection.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { ENGINE_SCHEMA } from "../../drivers/engine-schema.ts";
import {
  devRoleUrls,
  isPostgresUrl,
  OKE_DB_ROLES,
  OKE_DB_URL_ENV,
  type OkeDbRoleKey,
} from "../../drivers/pg-roles.ts";
import { runOkm, scrub, secretsOf, type RunOkmOptions } from "./okm.ts";

/** Variable `okm roles apply --admin-env` reads the admin URL from. */
export const ADMIN_URL_ENV = "OKE_ADMIN_DATABASE_URL";

/** What one provisioning run did. */
export type ProvisionResult =
  | {
      readonly ok: true;
      /** The five role URLs for the dev process and `.env.local`. */
      readonly env: Readonly<Record<string, string>>;
      /** `okm`'s own lines (created / exists / schema). */
      readonly text: string;
    }
  | {
      readonly ok: false;
      /** Why there are no role URLs; the stack keeps its admin `DATABASE_URL`. */
      readonly reason: string;
    };

/** Options for {@link provisionDevRoles}. */
export interface ProvisionDevRolesOptions extends Pick<RunOkmOptions, "spawn" | "timeoutMs"> {
  readonly cwd: string;
  /** The compose database's admin URL (`OKE_STORE_SQL_URL`). */
  readonly adminUrl: string;
  /** Login names when the app declares others than `oke_*` (a suite on a shared server). */
  readonly roles?: Readonly<Record<OkeDbRoleKey, string>>;
}

/**
 * True when the app has an `okmodel.config.*` (an OKModel app: it declares the roles).
 *
 * @param cwd - App root
 */
export function hasOkModelConfig(cwd: string): boolean {
  return ["ts", "mts", "js", "mjs"].some((ext) => existsSync(join(cwd, `okmodel.config.${ext}`)));
}

/**
 * Create the five roles on the local database, idempotently.
 *
 * @param options - App root and the admin URL
 */
export async function provisionDevRoles(
  options: ProvisionDevRolesOptions,
): Promise<ProvisionResult> {
  if (!isPostgresUrl(options.adminUrl)) {
    return { ok: false, reason: "the dev database is not postgres" };
  }
  if (!hasOkModelConfig(options.cwd)) {
    return { ok: false, reason: "no okmodel.config.ts — the roles are declared there" };
  }
  const env = devRoleUrls(options.adminUrl, options.roles);
  await dropConsoleBypass(options.adminUrl, (options.roles ?? OKE_DB_ROLES).console);
  await releaseEngineSchema(options.adminUrl, (options.roles ?? OKE_DB_ROLES).migrate);
  const run = await runOkm(
    options.cwd,
    ["roles", "apply", "--admin-env", ADMIN_URL_ENV, "--transfer-schema-ownership"],
    {
      overlay: { ...env, [ADMIN_URL_ENV]: options.adminUrl },
      ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    },
  );
  const secrets = secretsOf([options.adminUrl, ...Object.values(env)]);
  if (run.envelope === undefined) {
    return { ok: false, reason: scrub(run.failure ?? "okm roles apply gave no result", secrets) };
  }
  if (!run.envelope.ok) {
    const issue = run.envelope.errors[0];
    const detail =
      issue === undefined ? "okm roles apply failed" : `${issue.code}: ${issue.summary}`;
    return { ok: false, reason: scrub(`${detail}${issue?.fix ? ` — ${issue.fix}` : ""}`, secrets) };
  }
  // `okm roles apply` creates the engine's schemas, so applying a migration needs no right on
  // the database. `oke dev` also runs `okm push`, which can need a scratch schema, and that
  // needs CREATE. Idempotent; run as the admin, once per start.
  const migrate = (options.roles ?? OKE_DB_ROLES).migrate;
  const admin = new Bun.SQL(options.adminUrl, { max: 1, connectionTimeout: 10 });
  try {
    await admin.unsafe(
      `DO $oke_db_create$ BEGIN EXECUTE format('GRANT CREATE ON DATABASE %I TO %I', current_database(), '${migrate.replaceAll("'", "''")}'); END $oke_db_create$`,
    );
  } catch (error) {
    return {
      ok: false,
      reason: scrub(
        `could not let ${migrate} create schemas: ${(error as Error).message}`,
        secrets,
      ),
    };
  } finally {
    await admin.close();
  }
  const text =
    typeof run.envelope.data.text === "string" ? run.envelope.data.text.trim() : "roles ready";
  return { ok: true, env, text };
}

/**
 * `ALTER ROLE <console> NOBYPASSRLS` when an earlier release gave it that. Nothing to do
 * on a fresh database; a failure is left to `okm roles apply`, which reports the server.
 */
async function dropConsoleBypass(adminUrl: string, role: string): Promise<void> {
  const admin = new Bun.SQL(adminUrl, { max: 1, connectionTimeout: 10 });
  try {
    const rows = (await admin`SELECT 1 FROM pg_roles WHERE rolname = ${role} AND rolbypassrls`) as
      | unknown[]
      | undefined;
    if (rows !== undefined && rows.length > 0) {
      await admin.unsafe(`ALTER ROLE "${role.replaceAll('"', '""')}" NOBYPASSRLS`);
    }
  } catch {
    // The admin login cannot connect or may not alter roles.
  } finally {
    await admin.close();
  }
}

/**
 * Hand schema `oke` to the migration role. An earlier release's RLS helpers could create it
 * as the app's login; `okm roles apply` then stops (OKM1914) and the migration is refused.
 * Before the migration role exists it goes to `pg_database_owner`, which `roles apply` moves
 * on. A failure is left to `okm roles apply`, which reports the schema's owner.
 */
async function releaseEngineSchema(adminUrl: string, migrate: string): Promise<void> {
  const role = migrate.replaceAll("'", "''");
  const admin = new Bun.SQL(adminUrl, { max: 1, connectionTimeout: 10 });
  try {
    await admin.unsafe(`DO $oke_schema_owner$
DECLARE owner name;
BEGIN
  SELECT pg_get_userbyid(nspowner) INTO owner FROM pg_namespace WHERE nspname = '${ENGINE_SCHEMA}';
  IF owner IS NULL OR owner IN ('${role}', 'pg_database_owner') THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
    EXECUTE format('ALTER SCHEMA ${ENGINE_SCHEMA} OWNER TO %I', '${role}');
  ELSE
    ALTER SCHEMA ${ENGINE_SCHEMA} OWNER TO pg_database_owner;
  END IF;
END
$oke_schema_owner$`);
  } catch {
    // The admin login cannot connect or may not move the schema.
  } finally {
    await admin.close();
  }
}

/** The five role URL variable names, in the order `oke doctor` lists them. */
export const ROLE_URL_VARS = [
  OKE_DB_URL_ENV.app,
  OKE_DB_URL_ENV.migrate,
  OKE_DB_URL_ENV.console,
  OKE_DB_URL_ENV.viewer,
  OKE_DB_URL_ENV.vault,
] as const;

/** Options for {@link provisionDevRolesIntoStack}. */
export interface ProvisionIntoStackOptions extends Pick<RunOkmOptions, "spawn" | "timeoutMs"> {
  readonly cwd: string;
  /** The stack env of this run: `OKE_STORE_SQL_URL` is the admin URL, and the five role URLs are written back. */
  readonly stackEnv: Record<string, string>;
  /** Login names when the app declares others than `oke_*` (a suite on a shared server). */
  readonly roles?: Readonly<Record<OkeDbRoleKey, string>>;
}

/**
 * Provision the roles for a running dev stack, then point the stack at them:
 * `DATABASE_URL` becomes the `oke_app` login, and `MIGRATE_DATABASE_URL`,
 * `CONSOLE_DATABASE_URL`, `VIEWER_DATABASE_URL` and `VAULT_DATABASE_URL` are added, in `stackEnv` and in `.env.local`. The admin URL
 * stays in `OKE_STORE_SQL_URL`, used here and by nothing at runtime.
 *
 * @param options - App root and stack env
 */
export async function provisionDevRolesIntoStack(
  options: ProvisionIntoStackOptions,
): Promise<ProvisionResult> {
  const adminUrl = options.stackEnv.OKE_STORE_SQL_URL ?? options.stackEnv.DATABASE_URL;
  if (adminUrl === undefined) return { ok: false, reason: "the stack has no database URL" };
  const result = await provisionDevRoles({
    cwd: options.cwd,
    adminUrl,
    ...(options.roles !== undefined ? { roles: options.roles } : {}),
    ...(options.spawn !== undefined ? { spawn: options.spawn } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!result.ok) return result;
  Object.assign(options.stackEnv, result.env);
  const { mergeDotenvAssignments } = await import("../../drivers/vault-dotenv-parse.ts");
  const envPath = join(options.cwd, ".env.local");
  const existing = (await Bun.file(envPath).exists()) ? await Bun.file(envPath).text() : "";
  await Bun.write(envPath, mergeDotenvAssignments(existing, result.env));
  return result;
}
