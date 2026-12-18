/**
 * The Console's data connection — the developer team's tool, not an end-user role.
 *
 * It connects as `oke_console` (`CONSOLE_DATABASE_URL`): `BYPASSRLS`, so it sees every
 * tenant, and no DDL. To see what the app sees it stays on the same connection and
 * runs one transaction as the app role (`SET LOCAL ROLE oke_app`): the role is back
 * after COMMIT and after an error, because `SET LOCAL` ends with the transaction.
 *
 * It does not go through the OKModel client: OKModel refuses that client on a
 * `BYPASSRLS` login (OKM1707), and that refusal stays. This is the Console's own raw path.
 */
import { OKE_DB_ROLES, OKE_DB_URL_ENV } from "../../drivers/pg-roles.ts";
import { quotePgIdent } from "../../drivers/pg-rls.ts";
import type { SqlConnection } from "../../drivers/types.ts";

/**
 * `CONSOLE_DATABASE_URL`, or `undefined` when cross-tenant editing in the Console is off.
 *
 * @param env - Environment to read (default: the process's)
 */
export function consoleDatabaseUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const url = env[OKE_DB_URL_ENV.console]?.trim();
  return url === undefined || url === "" ? undefined : url;
}

/** An open Console data connection. */
export interface ConsoleData {
  /** The `oke_console` connection: every tenant's rows, no DDL. */
  readonly connection: SqlConnection;
  /**
   * Run `fn` in one transaction as the app role, under row-level security.
   * Commits when `fn` returns; rolls back when it throws. Either way the
   * connection is `oke_console` again afterwards.
   *
   * @param fn - Work in the transaction
   */
  asApp<T>(fn: (tx: SqlConnection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Open the Console's data connection.
 *
 * @param url - `CONSOLE_DATABASE_URL`
 * @param appRole - The role `asApp` switches to (default `oke_app`; a suite on a shared server passes its own)
 */
export async function openConsoleData(
  url: string,
  appRole: string = OKE_DB_ROLES.app,
): Promise<ConsoleData> {
  const { connectPostgres } = await import("../../drivers/postgres.ts");
  const connection = await connectPostgres({ url, pool: { max: 2 } });
  return {
    connection,
    asApp: (fn) => {
      if (connection.transaction === undefined) {
        throw new Error("oke console: the postgres connection has no transaction support");
      }
      return connection.transaction(async (tx) => {
        await tx.exec(`SET LOCAL ROLE ${quotePgIdent(appRole)}`);
        return fn(tx);
      });
    },
    close: () => connection.close(),
  };
}
