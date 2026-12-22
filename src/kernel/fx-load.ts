/**
 * Lazy loaders for `fx` chunks. Flat next to `fx.ts`: `import.meta.dir` must be the kernel directory in source and the output directory in `dist`.
 *
 * @module
 */

import type { FailFn } from "./errors.ts";
import { lazyRequire } from "./lazy-require.ts";
import type { KvStoreDecl } from "../elements/store.ts";
import type { RunTelemetry } from "./run-telemetry.ts";

export function loadFail(): FailFn {
  return lazyRequire<typeof import("./fail-helpers.ts")>(
    import.meta.dir,
    ["fail", "helpers"].join("-"),
  ).fail;
}

/** Lazy runs/window helpers — kept off the cold `oke` static graph. */
export function loadRunsWindow(): typeof import("../runs/window.ts") {
  const stem = ["win", "dow"].join("");
  try {
    return lazyRequire(`${import.meta.dir}/../runs`, stem);
  } catch {
    return lazyRequire(import.meta.dir, stem);
  }
}

/** Driver-backed SQL query builder — off the edge profile until `fx.store` opens SQL. */
export function loadFxSql(): typeof import("./fx-sql-handle.ts") {
  return lazyRequire(import.meta.dir, ["fx", "sql", "handle"].join("-"));
}

/** Guard and `tx` wrapper of the OKModel client — off the edge profile until `fx.store` opens one. */
export function loadFxModelClient(): typeof import("./fx-model-client.ts") {
  return lazyRequire(import.meta.dir, ["fx", "model", "client"].join("-"));
}

/** `fx.all` / `race` / `retry` / `using` — off the edge profile until called. */
export function loadConcurrency(): typeof import("./concurrency.ts") {
  return lazyRequire(import.meta.dir, ["concur", "rency"].join(""));
}

/**
 * Sync-load live SSE + Last-Event-ID resume only when `fx.live` runs.
 * A static import would pin `checkLiveResume` / 410 encoding on every
 * createFx — including Store-only `oke()` graphs.
 */
export function loadFxLiveStream(): typeof import("./fx-live-stream.ts") {
  return lazyRequire(import.meta.dir, ["fx", "live", "stream"].join("-"));
}

/** `fx.fetch` — keep host parsing + dry-run stub off cold edge / Store-only graphs. */
export function loadFxDecide(): typeof import("./fx-decide.ts") {
  return lazyRequire(import.meta.dir, ["fx", "decide"].join("-"));
}

export function loadFxFetch(): typeof import("./fx-fetch.ts") {
  return lazyRequire(import.meta.dir, ["fx", "fetch"].join("-"));
}

/**
 * Sync-load i18n catalogs only when `fx.t` runs.
 */
export function loadMessages(): typeof import("../i18n/messages.ts") {
  return lazyRequire(`${import.meta.dir}/../i18n`, ["mes", "sages"].join(""));
}

/** API-key methods of `fx.auth`. Computed stem — a static import would pin HMAC / api-keys. */
export function loadFxAuthKeys(): typeof import("./fx-auth-keys.ts") {
  return lazyRequire(import.meta.dir, ["fx", "auth", "keys"].join("-"));
}

export function loadFxTenantStore(): {
  kv: (
    mode: "in" | "out",
    tenantId: string | null,
    decl: KvStoreDecl,
    enabled: boolean,
    prop: string | symbol,
    payload: unknown,
  ) => unknown;
  path: (
    tenantId: string | null,
    enabled: boolean,
    contracts: { get(name: string): { perTenant?: boolean } | undefined } | undefined,
    name: string,
  ) => string;
  missingVault: (storagePath: string) => Error;
} {
  return lazyRequire(import.meta.dir, ["fx", "tenant", "store"].join("-"));
}

/** Tenant-table lookups of a `store.sql` declaration. */
export function loadPrincipalTenant(): typeof import("./principal-tenant.ts") {
  return lazyRequire(import.meta.dir, ["principal", "tenant"].join("-"));
}

/** Decision-label telemetry binding, off the graph until a run collects telemetry. */
export function loadDecisionLabels(): {
  bindDecisionLabelTelemetry(telemetry: RunTelemetry): void;
} {
  return lazyRequire(`${import.meta.dir}/../elements/ai/decisions`, ["lab", "els"].join(""));
}
