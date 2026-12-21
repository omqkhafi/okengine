/**
 * drizzle-kit child-env overlay — resolved from the configured `store.sql`
 * driver for the active env (never guessed from `DATABASE_URL` presence).
 */

import { resolveDriverId, type ConfigEnv, type OkeConfig } from "../config/index.ts";
import {
  drizzleDialectFromSqlDriver,
  type OkeDrizzleKitDialect,
} from "../drivers/drizzle-dialect.ts";
import { parseDotenv } from "../drivers/vault-dotenv-parse.ts";
import { OKE_DB_URL_ENV } from "../drivers/pg-roles.ts";
import { resolveComposeEnvPath } from "../elements/vault/chain.ts";

/** Resolved drizzle env context for one project env. */
export interface DrizzleKitEnvContext {
  /** Active env used for driver resolution. */
  readonly env: ConfigEnv;
  /** drizzle-kit dialect (from `SQL_DRIVER_TO_DRIZZLE_DIALECT`). */
  readonly dialect: OkeDrizzleKitDialect;
  /** Env overlay for the drizzle-kit child process. */
  readonly overlay: Record<string, string>;
}

/**
 * Load `.env.local` as a name→value map.
 *
 * @param cwd - Project root
 */
export async function readComposeEnv(cwd: string): Promise<Map<string, string>> {
  const { path } = resolveComposeEnvPath(cwd);
  const file = Bun.file(path);
  if (!(await file.exists())) return new Map();
  try {
    return parseDotenv(await file.text());
  } catch {
    return new Map();
  }
}

/**
 * Fill unset `process.env` keys from `.env.local` (never overwrites).
 *
 * SQL / Redis binders read `process.env` directly — Vault can resolve the
 * same file, but `oke db seed` must hydrate env before `app.boot()`.
 *
 * @param cwd - Project root
 * @returns Keys that were applied
 */
export async function applyComposeEnvToProcess(cwd: string): Promise<readonly string[]> {
  const compose = await readComposeEnv(cwd);
  const applied: string[] = [];
  for (const [key, value] of compose) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      applied.push(key);
    }
  }
  return applied;
}

/**
 * The compose env (`.env.local`) for an env: read for `dev` only, empty for
 * every other env, so a test or prod run never picks up a developer's file.
 *
 * @param cwd - Project root
 * @param env - Active {@link ConfigEnv}
 */
export async function composeEnvFor(cwd: string, env: ConfigEnv): Promise<Map<string, string>> {
  return env === "dev" ? await readComposeEnv(cwd) : new Map<string, string>();
}

/**
 * The database URLs for a child process. `DATABASE_URL` (the app login): the process env
 * first, then the compose file's `DATABASE_URL` or `OKE_STORE_SQL_URL`.
 * `MIGRATE_DATABASE_URL` and `CONSOLE_DATABASE_URL`: the process env, then the compose
 * file, and absent when neither has one. Empty when none is set.
 *
 * @param compose - Compose env from {@link composeEnvFor}
 */
export function databaseUrlOverlay(compose: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const url =
    process.env.DATABASE_URL ?? compose.get("DATABASE_URL") ?? compose.get("OKE_STORE_SQL_URL");
  if (url !== undefined) out.DATABASE_URL = url;
  for (const name of [OKE_DB_URL_ENV.migrate, OKE_DB_URL_ENV.console]) {
    const value = process.env[name] ?? compose.get(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * Set env keys on `process.env` for the length of one call, then put every key
 * back. Tools that read `process.env` directly (drizzle-kit, an `okmodel.config.ts`)
 * see the overlay.
 *
 * @param overlay - Env keys to set
 * @returns A function that restores the previous values
 */
export function applyEnvOverlay(overlay: Readonly<Record<string, string>>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overlay)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/**
 * Resolve the drizzle-kit env context for a project + env.
 *
 * Dialect comes from the configured driver via the exhaustive
 * `SQL_DRIVER_TO_DRIZZLE_DIALECT` map — a missing/unsupported driver id is a
 * compile-time gap there, and a clear runtime error here (never a silent
 * fallback).
 *
 * @param cwd - Project root
 * @param config - Loaded `oke.config.ts` (null → postgres/dev defaults)
 * @param env - Active {@link ConfigEnv}
 */
export async function resolveDrizzleKitEnv(
  cwd: string,
  config: OkeConfig | null | undefined,
  env: ConfigEnv,
): Promise<DrizzleKitEnvContext> {
  const driverId = resolveDriverId(config?.drivers?.store?.sql, env) ?? "postgres";
  if (driverId !== "postgres" && driverId !== "pglite") {
    throw new Error(
      `oke db: store.sql driver "${driverId}" is not supported by drizzle-kit (postgres | pglite)`,
    );
  }
  const dialect = drizzleDialectFromSqlDriver(driverId);

  const compose = await composeEnvFor(cwd, env);

  const overlay: Record<string, string> = { OKE_DRIZZLE_DIALECT: dialect };
  if (driverId === "pglite") {
    const url =
      process.env.OKE_PGLITE_URL ??
      compose.get("OKE_PGLITE_URL") ??
      (env === "test" ? "memory://" : ".oke/pgdata");
    overlay.OKE_PGLITE_URL = url;
    // drizzle-kit still wants a postgres-shaped URL for dialect postgresql when
    // not using PGlite kit plugins — prefer DATABASE_URL from compose for push.
  }
  Object.assign(overlay, databaseUrlOverlay(compose));
  return { env, dialect, overlay };
}
