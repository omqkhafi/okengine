/**
 * The runtime refuses a `DATABASE_URL` that is not the app login.
 *
 * Row-level security holds only for a role that cannot turn it off: not a superuser,
 * not `BYPASSRLS`, not the owner of the tables. Migrations connect as `oke_migrate`
 * (`MIGRATE_DATABASE_URL`) and the Console data tool as `oke_console`
 * (`CONSOLE_DATABASE_URL`); the runtime connects as `oke_app`.
 */
import { throwOke } from "../../kernel/errors.ts";
import {
  appRoleRefusal,
  isPostgresUrl,
  OKE_DB_ROLES,
  OKE_DB_URL_ENV,
  probeLoginRole,
  type LoginRole,
} from "../../drivers/pg-roles.ts";

/** Reads the login behind a URL. Tests pass one that answers from a fixture. */
export type LoginProbe = (url: string) => Promise<LoginRole>;

/**
 * Throw `STORE_ROLE_REFUSED` (OKE1114) when `url` logs in as a superuser, a role with
 * `BYPASSRLS`, or the owner of the tables. A URL that is not `postgres://` is left alone.
 *
 * @param url - The runtime's SQL URL
 * @param probe - Reads the login (default: one short connection, Bun's native client)
 */
export async function assertAppLogin(
  url: string,
  probe: LoginProbe = probeLoginRole,
): Promise<void> {
  if (!isPostgresUrl(url)) return;
  const login = await probe(url);
  const reason = appRoleRefusal(login);
  if (reason === undefined) return;
  throwOke("STORE_ROLE_REFUSED", {
    url: OKE_DB_URL_ENV.app,
    login: login.name,
    reason,
    app: OKE_DB_ROLES.app,
    migrate: OKE_DB_ROLES.migrate,
    console: OKE_DB_ROLES.console,
  });
}

/**
 * One check per URL, shared by every connection the runtime opens to it. A refusal
 * is final and stays cached; a failed probe (server down) is tried again.
 *
 * @param probe - Reads the login
 */
export function createAppLoginGuard(
  probe?: LoginProbe,
): (url: string | undefined) => Promise<void> {
  const checked = new Map<string, Promise<void>>();
  return (url) => {
    if (url === undefined) return Promise.resolve();
    let pending = checked.get(url);
    if (pending === undefined) {
      pending = assertAppLogin(url, probe);
      checked.set(url, pending);
      pending.catch((error: unknown) => {
        if (!(error instanceof Error && error.name === "OkeError")) checked.delete(url);
      });
    }
    return pending;
  };
}
