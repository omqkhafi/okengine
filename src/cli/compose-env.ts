/**
 * The env a CLI command runs a project under: `.env.local` for `dev`, and the
 * database URLs for the configured `store.sql` driver (never guessed from
 * `DATABASE_URL` presence).
 */

import { resolveDriverId, type ConfigEnv, type OkeConfig } from "../config/index.ts";
import { parseDotenv } from "../drivers/vault-dotenv-parse.ts";
import { OKE_DB_URL_ENV } from "../drivers/pg-roles.ts";
import { resolveComposeEnvPath } from "../elements/vault/chain.ts";

/** Resolved SQL env for one project env. */
export interface SqlEnvContext {
  /** Active env used for driver resolution. */
  readonly env: ConfigEnv;
  /** `store.sql` driver of that env. */
  readonly driverId: "postgres" | "pglite";
  /** Env overlay for the command. */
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
 * `MIGRATE_DATABASE_URL`, `CONSOLE_DATABASE_URL`, `VIEWER_DATABASE_URL` and `VAULT_DATABASE_URL`: the process env, then the compose
 * file, and absent when neither has one. Empty when none is set.
 *
 * @param compose - Compose env from {@link composeEnvFor}
 */
export function databaseUrlOverlay(compose: ReadonlyMap<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const url =
    process.env.DATABASE_URL ?? compose.get("DATABASE_URL") ?? compose.get("OKE_STORE_SQL_URL");
  if (url !== undefined) out.DATABASE_URL = url;
  for (const name of [
    OKE_DB_URL_ENV.migrate,
    OKE_DB_URL_ENV.console,
    OKE_DB_URL_ENV.viewer,
    OKE_DB_URL_ENV.vault,
  ]) {
    const value = process.env[name] ?? compose.get(name);
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * Set env keys on `process.env` for the length of one call, then put every key
 * back. Code that reads `process.env` directly (an `okmodel.config.ts`) sees the
 * overlay.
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
 * Resolve the SQL env for a project + env. An unsupported driver id is an error,
 * never a silent fallback.
 *
 * @param cwd - Project root
 * @param config - Loaded `oke.config.ts` (null → postgres/dev defaults)
 * @param env - Active {@link ConfigEnv}
 */
export async function resolveSqlEnv(
  cwd: string,
  config: OkeConfig | null | undefined,
  env: ConfigEnv,
): Promise<SqlEnvContext> {
  const driverId = resolveDriverId(config?.drivers?.store?.sql, env) ?? "postgres";
  if (driverId !== "postgres" && driverId !== "pglite") {
    throw new Error(`oke: store.sql driver "${driverId}" is not supported (postgres | pglite)`);
  }

  const compose = await composeEnvFor(cwd, env);

  const overlay: Record<string, string> = {};
  if (driverId === "pglite") {
    overlay.OKE_PGLITE_URL =
      process.env.OKE_PGLITE_URL ??
      compose.get("OKE_PGLITE_URL") ??
      (env === "test" ? "memory://" : ".oke/pgdata");
  }
  Object.assign(overlay, databaseUrlOverlay(compose));
  return { env, driverId, overlay };
}
