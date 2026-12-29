/**
 * The URLs of the Console's two database logins.
 *
 * - `CONSOLE_DATABASE_URL` (`oke_console`): the operator tables, and every edit, which sets
 *   the role `oke_app` for its transaction. Not `BYPASSRLS`, inherits nothing.
 * - `VIEWER_DATABASE_URL` (`oke_viewer`): every read. `SELECT` only, member of no role.
 */
import { OKE_DB_URL_ENV } from "../../drivers/pg-roles.ts";

type Env = Readonly<Record<string, string | undefined>>;

const read = (env: Env, name: string): string | undefined => {
  const url = env[name]?.trim();
  return url === undefined || url === "" ? undefined : url;
};

/**
 * `CONSOLE_DATABASE_URL`, or `undefined`.
 *
 * @param env - Environment to read (default: the process's)
 */
export function consoleDatabaseUrl(env: Env = process.env): string | undefined {
  return read(env, OKE_DB_URL_ENV.console);
}

/**
 * `VIEWER_DATABASE_URL`, or `undefined`.
 *
 * @param env - Environment to read (default: the process's)
 */
export function viewerDatabaseUrl(env: Env = process.env): string | undefined {
  return read(env, OKE_DB_URL_ENV.viewer);
}
