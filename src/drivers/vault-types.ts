/**
 * Protocol-named vault driver contracts.
 *
 * Driver ids: `env` · `vault` · `managed` · `memory`.
 * Never vendor names (`neon`, …) — vendor choice lives in `images`.
 */

/**
 * Protocol ids for vault drivers.
 *
 * `vault` is okengine's own encrypted-at-rest store; `managed` selects a
 * remote provider (AWS / Azure / GCP / Doppler / 1Password) or a
 * platform-injected bag.
 */
export type VaultDriverId = "env" | "vault" | "managed" | "memory";

/** Options when opening a vault backend. */
export interface VaultOpenOptions {
  /**
   * Pre-opened SQL connection for the built-in `vault` driver (tests / CLI).
   * Wins over {@link url} when set.
   */
  readonly connection?: import("./types.ts").SqlConnection;
  /** Path to a dotenv file (`env` driver). */
  readonly path?: string;
  /** Env prefix filter for the `env` driver (default: none — whole `process.env`). */
  readonly envPrefix?: string;
  /** Injected env map for tests (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Backend behind the `managed` driver — official: `aws-secrets-manager`,
   * `azure-key-vault`, `gcp-secret-manager`, `doppler`, `1password`.
   * Omit for platform-injected secrets.
   */
  readonly provider?: string;
  /** Base URL — Azure Key Vault URI, 1Password Connect host, Doppler origin. */
  readonly url?: string;
  /** Token / API key — Doppler service token, 1Password Connect token. */
  readonly token?: string;
  /**
   * Provider scope: AWS/Azure name prefix, GCP `project` or `project/prefix`,
   * Doppler `project/config`, 1Password vault name or UUID.
   */
  readonly mount?: string;
  /** Cloud region for regional managed providers. */
  readonly region?: string;
  /** Seed map for `memory` / `managed` drivers. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** HTTP fetch override for remote drivers and the webhook audit sink (tests). */
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Built-in vault audit block (`vault.audit`). Honored by the `vault` driver.
   * Omitted means the SQL hash chain.
   */
  readonly audit?: import("../elements/vault/types.ts").VaultAuditConfig;
}

/** Resolved secret bag — names → cleartext values. Never logged. */
export interface VaultBag {
  /** Protocol driver id. */
  readonly driverId: VaultDriverId;
  /**
   * Egress identity when the bag was opened / mutated over the network.
   * Omitted for `env` / `memory` / injected managed bags.
   */
  readonly external?: import("./external.ts").DriverExternal;
  /**
   * Read a secret by name.
   *
   * @param name - Secret contract name
   */
  get(name: string): string | undefined;
  /** All names present in this bag. */
  names(): readonly string[];
  /**
   * Write / overwrite a secret (mutable bags). Rejects when the backend did not
   * take the value, and the bag keeps the old one.
   * Used for per-subject crypto-shred keys in the runs store.
   *
   * @param name - Secret name
   * @param value - Cleartext
   */
  set?(name: string, value: string): Promise<void>;
  /**
   * Delete a secret (mutable bags). Erasure deletes the key, not the bytes.
   * Rejects when the backend did not take the delete.
   *
   * @param name - Secret name
   */
  delete?(name: string): Promise<boolean>;
  /** Close remote clients when applicable. */
  close?(): Promise<void>;
}

/** Vault driver factory. */
export interface VaultDriver {
  /** Protocol id. */
  readonly id: VaultDriverId;
  /**
   * Open a secret bag.
   *
   * @param options - Driver-specific open options
   */
  open(options?: VaultOpenOptions): Promise<VaultBag>;
}
