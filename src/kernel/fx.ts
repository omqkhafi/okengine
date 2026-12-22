/**
 * `fx` — the single door to the outside world.
 *
 * All world access goes through this object. Nothing in `src/elements` or
 * user flows may import `node:` / `bun:` modules directly. Every call that
 * touches a declared effect kind is capability-checked and ledgered.
 *
 * Drivers are stubs in v1 (in-memory). The surface is swappable wholesale
 * for deterministic tests (§7.6).
 */

import {
  isJsonResult,
  isJsonStreamResult,
  jsonResultBrand,
  type JsonResult,
  type JsonStreamResult,
} from "./json-result.ts";

export {
  RUNS_RESOURCE,
  AUTH_API_KEYS_RESOURCE,
  signalReadRef,
  resolveName,
  resolveStoreRef,
  hostFromFetchUrl,
} from "./fx/refs.ts";
export type { NamedRef } from "./fx/refs.ts";
export { freezePrincipal } from "./fx/principal.ts";
export type { FxAuth, FxOperator, FxPrincipal, FxTenant } from "./fx/principal.ts";
export type { FxClock, FxCache, FxLog, FxStubStoreHandle, FxStoreHandle } from "./fx/handles.ts";
export type {
  FxSendOptions,
  FxSendOtpOptions,
  FxVerifyOtpOptions,
  LiveTable,
  LiveQuery,
  FxDeliverOtpOptions,
  FxAskOptions,
  FxSearchOptions,
} from "./fx/call-options.ts";
export { sseFrame, sseComment, isSseFrame } from "./fx/json.ts";
export type { SseFrame, JsonPage, FxJson } from "./fx/json.ts";
export type { FxVaultSetOptions, FxVaultWriteResult, FxVaultStatus, FxVault } from "./fx/vault.ts";
export type { FxRuns } from "./fx/runs.ts";
export type { StepOptions, Fx } from "./fx/interface.ts";
export type { FxCallHandler, CreateFxOptions, FxContext } from "./fx/options.ts";
export { createFx, createFxContext } from "./fx/context.ts";

export type { FxRetryOptions, FxThunk } from "./concurrency.ts";

export type { FxAuthIdentity } from "./fx-auth-keys.ts";

export { isJsonResult, isJsonStreamResult, jsonResultBrand };

export type { JsonResult, JsonStreamResult };
