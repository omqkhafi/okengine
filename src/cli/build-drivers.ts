/**
 * `oke build` — the OKModel adapter an app selects, and whether its driver
 * package is installed.
 *
 * Server targets leave `node_modules` external, so a missing driver is not a
 * bundler error any more. This check is what stops it, before the app starts.
 */

import { OkeError } from "../kernel/errors.ts";
import { DB_DRIVER_NOT_INSTALLED } from "../kernel/errors-compiler.ts";
import {
  driverRefId,
  normalizeEnvDriverMap,
  type DbDriverId,
  type OkeConfig,
} from "../config/index.ts";

/**
 * The npm package each OKModel adapter binds. `bun` is `Bun.sql`: nothing to install.
 * The same ids the runtime switches on (`loadAdapterModule`).
 */
export const DB_DRIVER_PACKAGES: Readonly<Record<DbDriverId, string | undefined>> = {
  bun: undefined,
  postgresjs: "postgres",
  pg: "pg",
  pglite: "@electric-sql/pglite",
  neon: "@neondatabase/serverless",
};

/**
 * The adapter a production start opens: `db.driver`, else `pglite` when the
 * prod SQL driver is PGlite, else `bun` (what the runtime picks).
 *
 * @param config - Loaded `oke.config.ts`
 */
export function selectedDbDriver(config: OkeConfig): DbDriverId {
  if (config.db?.driver !== undefined) return config.db.driver;
  const sql = normalizeEnvDriverMap(config.drivers?.store?.sql)?.prod;
  return driverRefId(sql) === "pglite" ? "pglite" : "bun";
}

/**
 * Resolve a package from the app root.
 *
 * @param pkg - Package name
 * @param rootDir - App root
 */
function installed(pkg: string, rootDir: string): boolean {
  try {
    Bun.resolveSync(pkg, rootDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fail with OKE1904 when the selected adapter's driver package is missing.
 *
 * @param config - Loaded `oke.config.ts`
 * @param rootDir - App root
 * @param isInstalled - Resolver (tests)
 * @throws OkeError naming the package and the `bun add` command
 */
export function assertSelectedDriverInstalled(
  config: OkeConfig,
  rootDir: string,
  isInstalled: (pkg: string, rootDir: string) => boolean = installed,
): void {
  const driver = selectedDbDriver(config);
  const pkg = DB_DRIVER_PACKAGES[driver];
  if (pkg === undefined || isInstalled(pkg, rootDir)) return;
  throw new OkeError(DB_DRIVER_NOT_INSTALLED, { driver, package: pkg });
}
