/**
 * `fx.vault`: shapes and the capability-checked surface.
 *
 * @module
 */

import { resolveName, type NamedRef } from "./refs.ts";
import { Redacted } from "../redacted.ts";
import type { CreateFxOptions } from "./options.ts";
import { reversibilityOf, type EffectLedger } from "../effects.ts";
import type { CapabilityToken } from "../capability.ts";
import { loadFxTenantStore } from "../fx-load.ts";
import type { VaultActor, VaultAdapter } from "../../elements/vault.ts";
import { currentAbortSignal, abortError } from "../abort-scope.ts";
import { resolveDurationMs } from "../elapsed.ts";
import { isDryRun, DryRunWriteIsolationError } from "../dry-run.ts";

/** Options for {@link FxVault.set}. */
export interface FxVaultSetOptions {
  /** Relative expiry from now, in milliseconds. */
  readonly ttlMs?: number;
  /** Non-sensitive metadata stored beside the ciphertext. */
  readonly metadata?: Record<string, unknown>;
}

/** Identity of a written secret version. */
export interface FxVaultWriteResult {
  /** Canonical path that was written. */
  readonly path: string;
  /** Monotonic version of the new value. */
  readonly version: number;
}

/** Operational state of the bound Vault backend. */
export interface FxVaultStatus {
  /** Whether the master key is currently unavailable. */
  readonly sealed: boolean;
  /** Whether the backend has been initialized. */
  readonly initialized: boolean;
  /** Backend id (`sql`, `memory`, `vault`, …). */
  readonly backend: string;
}

/**
 * Vault surface on `fx`.
 *
 * `get` reads through the boot-time resolution chain and is the only method
 * every app has: the mutation and introspection methods need a bound
 * {@link CreateFxOptions.vaultAdapter} (the encrypted-at-rest backend) and
 * throw without one.
 */
export interface FxVault {
  /**
   * Read a vault secret (records `secret`).
   *
   * Returns a {@link Redacted} — printing / logging / serializing it yields a
   * placeholder, never the value. Call `.reveal()` at the one boundary that
   * needs the real value (e.g. passing a credential to a driver).
   *
   * @param secret - Secret name or handle
   */
  get(secret: NamedRef): Promise<Redacted<string>>;
  /**
   * Write a new version of a path (records `secret`).
   *
   * @param path - Secret path or handle
   * @param value - Cleartext value
   * @param options - TTL / metadata
   */
  set(path: NamedRef, value: string, options?: FxVaultSetOptions): Promise<FxVaultWriteResult>;
  /**
   * Write a new version with a fresh data key, retiring the previous one
   * (records `secret`).
   *
   * @param path - Secret path or handle
   * @param value - New cleartext value
   */
  rotate(path: NamedRef, value: string): Promise<FxVaultWriteResult>;
  /**
   * Crypto-shred a path (records `secret`). Returns whether anything went.
   *
   * @param path - Secret path or handle
   */
  delete(path: NamedRef): Promise<boolean>;
  /**
   * Enumerate secret paths (never values).
   *
   * @param prefix - Canonical path prefix filter
   */
  list(prefix?: string): Promise<readonly string[]>;
  /** Seal / initialization state of the backend. */
  status(): Promise<FxVaultStatus>;
}

/**
 * @returns `fx.vault`, and the secret gate other surfaces read through
 */
export function createVaultSurface(
  options: CreateFxOptions,
  ledger: EffectLedger,
  capability: CapabilityToken,
  now: () => number,
  secrets: NonNullable<CreateFxOptions["secrets"]>,
  tenant: { id: string | null },
): readonly [FxVault, FxGatedSecret] {
  const tenantOn = options.tenantEnabled === true;

  function tenantVaultPath(name: string): string {
    if (!tenantOn) return name;
    return loadFxTenantStore().path(tenant.id, true, options.vaultRuntime?.contracts, name);
  }

  const vaultActor: VaultActor = {
    type: "flow",
    id: options.flow,
    ...(options.runId !== undefined ? { requestId: options.runId } : {}),
  };

  /**
   * Capability-check a vault path and ledger the `secret` effect around it.
   *
   * Kept off {@link gated} deliberately: secret access is never journaled,
   * so a durable replay re-reads the live value instead of resurrecting a
   * rotated one from the journal.
   *
   * @param name - Secret path
   * @param body - Work to run under the gate
   */
  async function gatedSecret<T>(name: string, body: () => T | Promise<T>): Promise<T> {
    const signal = currentAbortSignal();
    if (signal.aborted) throw abortError(signal.reason);
    capability.assert("secret", name);
    const timestamp = now();
    const t0 = performance.now();
    try {
      return await body();
    } finally {
      ledger.record({
        kind: "secret",
        resource: name,
        timestamp,
        duration: resolveDurationMs(now() - timestamp, performance.now() - t0),
        reversibility: reversibilityOf("secret"),
      });
    }
  }

  /**
   * @param op - Method name for the error message
   */
  function vaultAdapterFor(op: string): VaultAdapter {
    const adapter = options.vaultAdapter;
    if (!adapter) {
      throw new Error(
        `fx.vault.${op} needs a bound Vault backend — configure the vault element (drivers.vault = "vault") or pass vaultAdapter to createFx`,
      );
    }
    return adapter;
  }

  /**
   * @param op - Method name for the error message
   * @param path - Secret path
   */
  function refuseDryRunVaultWrite(op: string, path: string): void {
    if (isDryRun()) {
      throw new DryRunWriteIsolationError(
        `fx.vault.${op}("${path}") cannot isolate writes during dry-run; dry-run refused rather than risk mutating a live secret.`,
      );
    }
  }

  const vaultSurface: FxVault = {
    get(secret) {
      const name = resolveName(secret);
      return gatedSecret(name, async () => {
        const path = tenantVaultPath(name);
        if (path !== name) {
          if (options.vaultAdapter) {
            const rec = await options.vaultAdapter.get(path);
            if (!rec) {
              throw loadFxTenantStore().missingVault(path);
            }
            return new Redacted(rec.value);
          }
          const value = secrets[path] ?? secrets[name] ?? `[secret:${path}]`;
          return new Redacted(value);
        }
        const value = options.vaultRuntime
          ? options.vaultRuntime.read(name)
          : (secrets[name] ?? `[secret:${name}]`);
        return new Redacted(value);
      });
    },
    set(path, value, setOptions) {
      const name = resolveName(path);
      return gatedSecret(name, async () => {
        refuseDryRunVaultWrite("set", name);
        const storage = tenantVaultPath(name);
        const written = await vaultAdapterFor("set").set(storage, value, {
          ...(setOptions?.ttlMs !== undefined ? { ttlMs: setOptions.ttlMs } : {}),
          ...(setOptions?.metadata !== undefined ? { metadata: setOptions.metadata } : {}),
          actor: vaultActor,
        });
        return { path: written.path, version: written.version };
      });
    },
    rotate(path, value) {
      const name = resolveName(path);
      return gatedSecret(name, async () => {
        refuseDryRunVaultWrite("rotate", name);
        const storage = tenantVaultPath(name);
        const written = await vaultAdapterFor("rotate").rotate(storage, value, {
          actor: vaultActor,
        });
        return { path: written.path, version: written.version };
      });
    },
    delete(path) {
      const name = resolveName(path);
      return gatedSecret(name, async () => {
        refuseDryRunVaultWrite("delete", name);
        return vaultAdapterFor("delete").delete(tenantVaultPath(name), { actor: vaultActor });
      });
    },
    async list(prefix) {
      const entries = await vaultAdapterFor("list").list({
        ...(prefix !== undefined ? { prefix } : {}),
        actor: vaultActor,
      });
      return entries.map((entry) => entry.path);
    },
    async status() {
      const adapter = vaultAdapterFor("status");
      const state = await adapter.status();
      return { sealed: state.sealed, initialized: state.initialized, backend: adapter.id };
    },
  };

  return [vaultSurface, gatedSecret];
}

/** Capability-checked, ledgered, never journaled secret access. */
export type FxGatedSecret = <T>(name: string, body: () => T | Promise<T>) => Promise<T>;
