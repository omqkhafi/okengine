/**
 * `vault` driver — okengine's own encrypted-at-rest secret store.
 *
 * The built-in Vault is asynchronous and path-addressed
 * ({@link BuiltinVaultAdapter}), while the boot resolution chain wants a
 * synchronous name→value {@link VaultBag}. This driver bridges the two: at
 * `open` it unseals with `OKE_VAULT_MASTER_KEY`, snapshots every live secret
 * into a bag, and keeps the adapter around for write-through.
 *
 * Boot must not die because the operator has not run `oke vault init` yet: a vault
 * that is not initialized, or sealed, degrades to the seed bag and the Vault runtime
 * reports the missing contracts as ordinary gaps. Every other failure (permission
 * denied, a refused login, an unreachable database) is reported as itself.
 *
 * On Postgres the vault has its own login, `oke_vault` (`VAULT_DATABASE_URL`): the app
 * login holds no grant on the vault tables.
 */

import {
  createBuiltinVaultAdapter,
  sqlConnectionAsExec,
  type BuiltinVaultAdapter,
} from "../elements/vault/builtin-adapter.ts";
import { isVaultError } from "../elements/vault/errors.ts";
import { throwOke } from "../kernel/errors.ts";
import { isPostgresUrl, OKE_DB_ROLES, OKE_DB_URL_ENV } from "./pg-roles.ts";
import type { SqlConnection } from "./types.ts";
import type { VaultBag, VaultDriver, VaultOpenOptions } from "./vault-types.ts";

/** Environment variable holding the base64 master key. */
export const VAULT_MASTER_KEY_ENV = "OKE_VAULT_MASTER_KEY";

/** Test-only handle to the adapter a bag is sealing on {@link VaultBag.close}. */
export const VAULT_BAG_ADAPTER = Symbol.for("oke.vault.bagAdapter");

/** Options for {@link openBuiltinVaultAdapter}. */
export interface OpenBuiltinVaultOptions {
  /** SQL URL. Falls back to {@link resolveVaultSqlUrl}, then PGlite. */
  readonly url?: string;
  /** Pre-opened SQL connection — wins over `url`. */
  readonly connection?: SqlConnection;
  /** Base64 master key to unseal with. Defaults to `OKE_VAULT_MASTER_KEY`. */
  readonly masterKey?: string;
  /** Injected env map for tests. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** DEKs re-wrapped per master-rotation batch. */
  readonly kekRewrapBatchSize?: number;
  /** `vault.audit` from config. Omitted means the SQL hash chain. */
  readonly audit?: import("../elements/vault/types.ts").VaultAuditConfig;
  /** Fetch override for the webhook audit sink (tests). */
  readonly fetch?: typeof globalThis.fetch;
}

/** An adapter plus the connection this module opened for it, if any. */
export interface OpenedBuiltinVault {
  /** The built-in adapter, unsealed when a valid master key was available. */
  readonly adapter: BuiltinVaultAdapter;
  /** Close the underlying connection when this module opened it. */
  close(): Promise<void>;
}

/**
 * The URL the built-in vault connects to: `VAULT_DATABASE_URL`, or — only when the app has
 * no Postgres URL — the non-Postgres URL it configured (PGlite), or nothing. Never the app
 * login: it holds no grant on the vault tables.
 *
 * @param env - Environment to read
 * @throws OkeError `STORE_VAULT_URL_MISSING` (OKE1121) when the app's URL is Postgres and the vault URL is not set
 */
export function resolveVaultSqlUrl(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const vaultUrl = env[OKE_DB_URL_ENV.vault]?.trim();
  if (vaultUrl !== undefined && vaultUrl !== "") return vaultUrl;
  const appUrl = (env.DATABASE_URL ?? env.OKE_STORE_SQL_URL)?.trim();
  if (appUrl !== undefined && isPostgresUrl(appUrl)) {
    throwOke("STORE_VAULT_URL_MISSING", {
      url: OKE_DB_URL_ENV.vault,
      vault: OKE_DB_ROLES.vault,
      app: OKE_DB_ROLES.app,
    });
  }
  return appUrl === "" ? undefined : appUrl;
}

/**
 * Open the built-in Vault adapter over SQL, unsealing when a master key is
 * available.
 *
 * Used by the CLI (`oke vault …`) and Console, which need the full
 * path-addressed surface rather than a flat bag.
 *
 * @param options - URL / connection / master key / batch size
 */
export async function openBuiltinVaultAdapter(
  options: OpenBuiltinVaultOptions = {},
): Promise<OpenedBuiltinVault> {
  const env = options.env ?? process.env;
  let owned: SqlConnection | undefined;
  let connection = options.connection;
  if (!connection) {
    owned = await connectVaultSql(options.url ?? resolveVaultSqlUrl(env));
    connection = owned;
  }

  const adapter = createBuiltinVaultAdapter({
    db: sqlConnectionAsExec(connection),
    ...(options.kekRewrapBatchSize === undefined
      ? {}
      : { kekRewrapBatchSize: options.kekRewrapBatchSize }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  const masterKey = options.masterKey ?? env[VAULT_MASTER_KEY_ENV];
  if (masterKey !== undefined && masterKey.trim().length > 0) {
    try {
      await adapter.unseal(masterKey);
    } catch (error) {
      await owned?.close().catch(() => undefined);
      throw error;
    }
  }

  return {
    adapter,
    async close() {
      await owned?.close();
    },
  };
}

/**
 * Built-in Vault driver. Reads resolve from a snapshot taken at `open`.
 */
export const builtinVaultDriver: VaultDriver = {
  id: "vault",
  async open(options: VaultOpenOptions = {}): Promise<VaultBag> {
    const map = new Map<string, string>(
      Object.entries(options.secrets ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );

    const env = options.env ?? process.env;
    const url =
      options.connection === undefined ? (options.url ?? resolveVaultSqlUrl(env)) : undefined;

    let opened: OpenedBuiltinVault | undefined;
    // With no SQL configured there is nothing to snapshot, and spinning up a
    // throwaway PGlite instance would cost every boot ~1s for an empty bag.
    if (options.connection !== undefined || url !== undefined) {
      // Opened sealed, so a failed unseal still leaves an adapter whose writes say why.
      opened = await openBuiltinVaultAdapter({
        env,
        masterKey: "",
        ...(options.connection !== undefined ? { connection: options.connection } : { url }),
        ...(options.audit === undefined ? {} : { audit: options.audit }),
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      });
      try {
        await snapshot(opened.adapter, env[VAULT_MASTER_KEY_ENV], map);
      } catch (err) {
        if (!isVaultError(err, "NOT_INITIALIZED") && !isVaultError(err, "SEALED")) {
          await opened.close().catch(() => undefined);
          throw err;
        }
      }
    }

    const adapter = opened?.adapter;
    return {
      driverId: "vault",
      ...(adapter === undefined ? {} : { [VAULT_BAG_ADAPTER]: adapter }),
      get(name) {
        return map.get(name);
      },
      names() {
        return [...map.keys()];
      },
      async set(name, value) {
        // The store first: a refused write must not leave the value looking saved.
        await adapter?.set(name, value);
        map.set(name, value);
      },
      async delete(name) {
        const removed = (await adapter?.delete(name)) ?? false;
        return map.delete(name) || removed;
      },
      async close() {
        // Auto-seal on bag close (app stop / SIGTERM → bootResult.close → vault.close).
        // Clears the in-memory master key before the SQL connection drops.
        if (adapter !== undefined && adapter.getUnsealer() !== null) {
          try {
            await adapter.seal();
          } catch {
            // The key is already cleared from memory; only the status row was not written.
          }
        }
        await opened?.close();
      },
    } as VaultBag;
  },
};

/**
 * Unseal when a master key is held and copy every live secret into `map`. Without a
 * key, read the status, so a refused or unreachable database is still reported.
 *
 * @param adapter - Sealed adapter
 * @param masterKey - `OKE_VAULT_MASTER_KEY`, when set
 * @param map - Seed bag to fill
 */
async function snapshot(
  adapter: BuiltinVaultAdapter,
  masterKey: string | undefined,
  map: Map<string, string>,
): Promise<void> {
  if (masterKey === undefined || masterKey.trim().length === 0) {
    await adapter.status();
    return;
  }
  await adapter.unseal(masterKey);
  for (const entry of await adapter.list()) {
    try {
      const secret = await adapter.get(entry.path);
      if (secret) map.set(entry.path, secret.value);
    } catch (err) {
      // One expired secret is a gap in its own contract, not a broken store.
      if (!isVaultError(err, "EXPIRED")) throw err;
    }
  }
}

/**
 * Open the SQL connection backing the built-in Vault.
 *
 * A real Postgres URL uses the `postgres` driver; anything else (including
 * no URL at all) uses PGlite so local dev and tests work with no services.
 *
 * @param url - Resolved SQL URL, when configured
 */
async function connectVaultSql(url: string | undefined): Promise<SqlConnection> {
  if (url !== undefined && /^postgres(ql)?:\/\//.test(url)) {
    const { connectPostgres } = await import("./postgres.ts");
    // One connection of its own: the adapter runs one statement or transaction at a time.
    return connectPostgres({ url, pool: { max: 1 } });
  }
  const { connectPglite } = await import("./pglite.ts");
  return connectPglite(url === undefined ? {} : { url });
}
