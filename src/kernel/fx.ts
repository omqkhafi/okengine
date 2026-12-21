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
import type { Effects, ResourceRef, SignalResourceRef } from "../manifest/types.ts";
import type { FlowInput, FlowOutput } from "./flow.ts";
import { isMcpToolRef } from "../manifest/mcp-ref.ts";
import type {
  FilesStoreDecl,
  FilesStoreFxHandle,
  IndexStoreDecl,
  IndexStoreFxHandle,
  KvStoreDecl,
  KvStoreFxHandle,
  SqlStoreDecl,
  StoreDecl,
  StoreHandle,
  StoreRuntime,
  SqlStoreHandle,
} from "../elements/store.ts";
import { dbContextOf } from "./principal-context.ts";
import {
  identityOf,
  type JobIdentity,
  type Principal,
  type PrincipalSurface,
} from "./principal.ts";
import type { ModelFxClient } from "../elements/store/okmodel-client.ts";
import { isOkModelSchema, type OkModelSchemaLike } from "../elements/store/okmodel-schema.ts";
import type { RlsIdentity } from "../drivers/pg-rls.ts";
import type { LiveConfig } from "../config/index.ts";
import type { SignalDecl, SignalRuntime } from "../elements/signal.ts";
import type { DeadLetter, SignalEmitOptions } from "../drivers/signal-types.ts";
import { currentSignalTransaction } from "./signal-tx.ts";
import type { VaultActor, VaultAdapter, VaultRuntime } from "../elements/vault.ts";
import type { ChannelRuntime } from "../elements/channel.ts";
import type { AgentApprovalResolveResult } from "../elements/ai/approval.ts";
import type { AiRuntime } from "../elements/ai.ts";
import type { AgUiEvent } from "../elements/ai/events.ts";
import type { AiMessage } from "../drivers/ai-types.ts";
import { parseDurationMs } from "../elements/clock/duration.ts";
import type { ApiKeyStore } from "../auth/api-keys.ts";
import type { FxAuthIdentity, FxAuthKeyMethods } from "./fx-auth-keys.ts";
import type { FxAuthTenantMethods } from "./fx-auth-tenants.ts";
import type { TenantStore } from "../auth/tenants.ts";
import type { SessionCrypto, SessionStore } from "../auth/sessions.ts";
import type { Manifest } from "../manifest/types.ts";
import { createCapabilityToken, type CapabilityToken } from "./capability.ts";
import {
  createEffectLedger,
  recordEffect,
  reversibilityOf,
  type EffectExternal,
  type EffectLedger,
} from "./effects.ts";
import { resolveDurationMs } from "./elapsed.ts";
import {
  DryRunWriteIsolationError,
  isDryRun,
  recordWouldHaveFired,
  touchDryRunStore,
} from "./dry-run.ts";
import { throwOke, type FailFn } from "./errors.ts";
import { abortError, currentAbortSignal, linkAbort, withAbortSignal } from "./abort-scope.ts";
import type { FxRetryOptions, FxThunk } from "./concurrency.ts";
import { maskRedactedDeep, Redacted } from "./redacted.ts";
import type { JournalSession, JournalStepOptions } from "./journal.ts";

/** Options for {@link Fx.step} — see {@link JournalStepOptions}. */
export type StepOptions<T> = JournalStepOptions<T>;
import { type RunTelemetry } from "./run-telemetry.ts";
import type { RunsRuntime } from "../runs/runtime.ts";
import type { RunsRow, WideEvent } from "../runs/types.ts";
import type { RunWindowStats, SloBreach } from "../runs/window.ts";
import type { MessageCatalogs } from "../i18n/messages.ts";
import { okid } from "../okid.ts";
import { lazyRequire } from "./lazy-require.ts";
import type { AppMessageKey, MessageValues } from "../i18n/types.ts";

function loadFail(): FailFn {
  return lazyRequire<typeof import("./fail-helpers.ts")>(
    import.meta.dir,
    ["fail", "helpers"].join("-"),
  ).fail;
}

/** Lazy runs/window helpers — kept off the cold `oke` static graph. */
function loadRunsWindow(): typeof import("../runs/window.ts") {
  const stem = ["win", "dow"].join("");
  try {
    return lazyRequire(`${import.meta.dir}/../runs`, stem);
  } catch {
    return lazyRequire(import.meta.dir, stem);
  }
}

/** Driver-backed SQL query builder — off the edge profile until `fx.store` opens SQL. */
function loadFxSql(): typeof import("./fx-sql-handle.ts") {
  return lazyRequire(import.meta.dir, ["fx", "sql", "handle"].join("-"));
}

/** Guard and `tx` wrapper of the OKModel client — off the edge profile until `fx.store` opens one. */
function loadFxModelClient(): typeof import("./fx-model-client.ts") {
  return lazyRequire(import.meta.dir, ["fx", "model", "client"].join("-"));
}

/** `fx.all` / `race` / `retry` / `using` — off the edge profile until called. */
function loadConcurrency(): typeof import("./concurrency.ts") {
  return lazyRequire(import.meta.dir, ["concur", "rency"].join(""));
}

/**
 * Sync-load live SSE + Last-Event-ID resume only when `fx.live` runs.
 * A static import would pin `checkLiveResume` / 410 encoding on every
 * createFx — including Store-only `oke()` graphs.
 */
function loadFxLiveStream(): typeof import("./fx-live-stream.ts") {
  return lazyRequire(import.meta.dir, ["fx", "live", "stream"].join("-"));
}

/**
 * Split `fx.run` input into one message or a history.
 *
 * @param input - String, `{ message }`, or `{ messages }`
 */
function agentTurn(input: unknown): { message?: string; messages?: readonly AiMessage[] } {
  if (typeof input === "string") return { message: input };
  if (input && typeof input === "object") {
    const record = input as { message?: unknown; messages?: unknown };
    const hasMessage = "message" in record && record.message !== undefined;
    const hasMessages = "messages" in record && record.messages !== undefined;
    if (hasMessage && hasMessages) {
      throw new TypeError("fx.run: pass message or messages, not both");
    }
    if (hasMessages && Array.isArray(record.messages)) {
      return { messages: record.messages as readonly AiMessage[] };
    }
    if (hasMessage) return { message: String(record.message) };
  }
  return { message: JSON.stringify(input ?? {}) };
}

/** `fx.fetch` — keep host parsing + dry-run stub off cold edge / Store-only graphs. */
function loadFxDecide(): typeof import("./fx-decide.ts") {
  return lazyRequire(import.meta.dir, ["fx", "decide"].join("-"));
}

function loadFxFetch(): typeof import("./fx-fetch.ts") {
  return lazyRequire(import.meta.dir, ["fx", "fetch"].join("-"));
}

/** Resource ref Flows declare to read the Runs store via {@link Fx.runs}. */
export const RUNS_RESOURCE = "runs";

/**
 * Resource ref Flows declare for {@link Fx.auth} key management.
 * Same string as `src/auth/api-keys.ts` — defined here so the HMAC / key-store
 * module stays off the edge and Store-only graphs.
 */
export const AUTH_API_KEYS_RESOURCE = "auth:api-keys";

/**
 * Capability ref for {@link Fx.deadLetters} / {@link Fx.live} — `signal:<name>`, never a store facet.
 *
 * @param name - Signal name
 */
export function signalReadRef(name: string): SignalResourceRef {
  return `signal:${name}`;
}

export type { FxRetryOptions, FxThunk } from "./concurrency.ts";

/** Named ref: plain string or `{ name }` element handle (optional pin). */
export type NamedRef = string | { readonly name: string; readonly version?: number };

/** Input of {@link Fx.call}: the flow's input, or `unknown` for a name. */
type FxCallInput<F> = FlowInput<F>;

/** Result of {@link Fx.call}: the flow's output, or `unknown` for a name. */
type FxCallResult<F> = Promise<FlowOutput<F>>;

/** Resolve a {@link NamedRef} to its string id (`name@version` when pinned). */
export function resolveName(ref: NamedRef): string {
  if (typeof ref === "string") return ref;
  return ref.version !== undefined ? `${ref.name}@${ref.version}` : ref.name;
}

/** Resolve a store argument to a `facet:name` resource ref. */
export function resolveStoreRef(ref: NamedRef | { readonly ref: ResourceRef }): ResourceRef {
  if (typeof ref === "string") return ref as ResourceRef;
  if ("ref" in ref) return ref.ref;
  return ref.name as ResourceRef;
}

export type { FxAuthIdentity } from "./fx-auth-keys.ts";

/** Auth principal on the user plane. */
export interface FxAuth extends FxAuthIdentity, FxAuthKeyMethods, FxAuthTenantMethods {}

/** Operator principal on the Console plane. */
export interface FxOperator {
  readonly id: string | null;
}

/**
 * Read-only originating identity for audit / attribution.
 * Never consulted by gate evaluation — authorization stays on {@link Fx.auth}.
 */
export interface FxPrincipal {
  readonly userId: string | null;
  readonly operatorId: string | null;
  readonly scopes: ReadonlySet<string>;
  readonly verified?: boolean;
  readonly plane?: "user" | "operator";
}

/**
 * Freeze a principal snapshot for propagation across {@link Fx.call}.
 *
 * @param p - Live or frozen principal
 */
export function freezePrincipal(p: FxPrincipal): FxPrincipal {
  return {
    userId: p.userId,
    operatorId: p.operatorId,
    scopes: new Set(p.scopes),
    ...(p.verified !== undefined ? { verified: p.verified } : {}),
    ...(p.plane !== undefined ? { plane: p.plane } : {}),
  };
}

/** Active tenant (multi-tenancy as a dimension of `fx`). */
export interface FxTenant {
  readonly id: string | null;
}

/** Clock surface on `fx`. */
export interface FxClock {
  /**
   * Current epoch-ms (injectable via {@link CreateFxOptions.now}).
   * Pass into SQL `timestamp` / `date` columns as-is — store insert/update
   * and WHERE binds coerce finite numbers and parseable ISO strings to `Date`.
   */
  now(): number;
  /**
   * Instant `duration` before {@link FxClock.now} (`"30d"` → now − 30 days).
   * Uses the same duration strings as {@link FxClock.sleep} / `every()`.
   *
   * @param duration - Duration string (e.g. `"30d"`, `"2h"`)
   */
  ago(duration: string): number;
  /**
   * Instant `duration` after {@link FxClock.now} (`"14d"` → now + 14 days).
   * Uses the same duration strings as {@link FxClock.sleep} / `every()`.
   *
   * @param duration - Duration string (e.g. `"14d"`, `"15m"`)
   */
  fromNow(duration: string): number;
  /**
   * Span in milliseconds (`"30d"` → `2_592_000_000`). Compose with a stored
   * instant: `createdAt + fx.clock.duration("7d")`. Unknown strings are `0`.
   *
   * @param duration - Duration string (e.g. `"30d"`, `"200ms"`)
   */
  duration(duration: string): number;
  /**
   * Durable sleep — when the flow is `durable`, journals the wake time and
   * survives restart / deploy. Without a journal, resolves immediately
   * (non-durable flows).
   *
   * @param label - Step label for the journal
   * @param duration - Duration string (e.g. `"7d"`, `"2m"`)
   */
  sleep(label: string, duration: string): Promise<void>;
}

/** In-memory cache surface. */
export interface FxCache {
  /**
   * Get a cached value.
   *
   * @param key - Cache key
   */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * Set a cached value.
   *
   * @param key - Cache key
   * @param value - Value to store
   * @param ttl - Optional TTL string (ignored by the stub)
   */
  set(key: string, value: unknown, ttl?: string): Promise<void>;
  /**
   * Get-or-set helper.
   *
   * @param key - Cache key
   * @param ttl - TTL string (ignored by the stub)
   * @param produce - Producer when missing
   */
  getOrSet<T>(key: string, ttl: string, produce: () => T | Promise<T>): Promise<T>;
}

/** Structured logger surface. */
export interface FxLog {
  /** Debug line. */
  debug(message: string, data?: Record<string, unknown>): void;
  /** Info line. */
  info(message: string, data?: Record<string, unknown>): void;
  /** Warning line. */
  warn(message: string, data?: Record<string, unknown>): void;
  /** Error line. */
  error(message: string, data?: Record<string, unknown>): void;
}

/**
 * In-memory / stub store handle when no {@link StoreRuntime} is bound.
 * Read ops record `read`; write ops record `write`.
 */
export interface FxStubStoreHandle {
  /** Resource ref this handle is bound to. */
  readonly ref: ResourceRef;
  /**
   * Read a value by key (records a `read` effect).
   *
   * @param key - Row / entry key
   */
  get(key: string): Promise<unknown>;
  /**
   * Write a value by key (records a `write` effect).
   *
   * @param key - Row / entry key
   * @param value - Value to store
   */
  set(key: string, value: unknown): Promise<void>;
  /**
   * Stub select — records a `read` and returns all rows.
   */
  select(): Promise<unknown[]>;
  /**
   * Stub insert — records a `write`.
   *
   * @param row - Row to insert
   */
  insert(row: Record<string, unknown>): Promise<{ id: string }>;
  /**
   * Stub delete — records a `write`.
   *
   * @param key - Row key
   */
  delete(key: string): Promise<boolean>;
  /**
   * Audit-plugin convenience (no-op on the stub).
   *
   * @param _ctx - Unused context
   */
  log(_ctx?: unknown): Promise<void>;
  /** Audit-plugin CLI convenience. */
  exportCsv(): Promise<string>;
}

/**
 * Handle returned by {@link Fx.store} — driver-backed SQL/KV/files/index
 * when a runtime is bound, otherwise the in-memory stub.
 */
export type FxStoreHandle = StoreHandle | FxStubStoreHandle;

/** Options for {@link Fx.send}. */
export interface FxSendOptions {
  readonly to?: string;
  readonly via?: readonly NamedRef[];
  readonly data?: Record<string, unknown>;
  /** Explicit recipient locale (wins over profile / Accept-Language). */
  readonly locale?: string;
  /** Profile locale for the channel resolution chain. */
  readonly profileLocale?: string;
  /** Raw `Accept-Language` header value. */
  readonly acceptLanguage?: string;
}

/** Options for {@link Fx.sendOtp} (provider-managed SMS OTP). */
export interface FxSendOtpOptions {
  /** Recipient phone number (E.164). */
  readonly to: string;
  /** Unique id for this verification flow (required again on verify). */
  readonly requestId: string;
  /** Message language (`en` or `ar`). */
  readonly lang?: "en" | "ar";
  /** Optional note appended to the OTP SMS. */
  readonly note?: string;
  /** Sender id override. */
  readonly from?: string;
}

/** Options for {@link Fx.verifyOtp}. */
export interface FxVerifyOtpOptions {
  /** Recipient phone number (same as send). */
  readonly to: string;
  /** Same {@link FxSendOtpOptions.requestId} used when sending. */
  readonly requestId: string;
  /** OTP code the user entered. */
  readonly code: string;
  /** Message language (`en` or `ar`). */
  readonly lang?: "en" | "ar";
  /** Sender id override. */
  readonly from?: string;
  /** Optional note. */
  readonly note?: string;
}

/** A table of the scoped client that declares `watch: watch()`. */
export interface LiveTable {
  readonly find: (...args: never[]) => unknown;
  readonly watch: (...args: never[]) => unknown;
}

/**
 * What `find` of that table takes, with `limit` required: read off the live form
 * of `watch`, OKModel's last overload of it (`find` has too many to infer from).
 */
export type LiveQuery<T extends LiveTable> = T extends {
  watch(options: infer O, handler: never): unknown;
}
  ? O extends { readonly query: infer Q }
    ? // OKModel's excess-key guard leaves `never` keys here; they are not options.
      { [K in keyof Q as [Q[K]] extends [never] ? never : K]: Q[K] } & { readonly limit: number }
    : never
  : never;

/** Options for {@link Fx.deliverOtp} (Tier-2 multi-channel delivery). */
export interface FxDeliverOtpOptions {
  /** Preferred channel order. */
  readonly channels: readonly ("sms" | "whatsapp" | "email")[];
  /** Template name per medium. */
  readonly templates: Readonly<Partial<Record<"sms" | "whatsapp" | "email", string>>>;
  readonly email?: string;
  readonly phone?: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly locale?: string;
  /** Explicit single-channel resend — no cross-medium failover. */
  readonly only?: "sms" | "whatsapp" | "email";
}

/** Options for {@link Fx.ask}. */
export interface FxAskOptions {
  readonly via?: readonly NamedRef[];
  /** Per-call deadline — overrides prompt `timeout` (`"30s"` or ms). */
  readonly timeout?: string | number;
  /** Flow refs offered as tools — each model call goes through `fx.call`. */
  readonly tools?: readonly NamedRef[];
  /** Bound on tool invocations (default 6). */
  readonly maxSteps?: number;
  /** Yield AG-UI events instead of resolving to the validated object. */
  readonly stream?: boolean;
}

/** Options for {@link Fx.search}. */
export interface FxSearchOptions {
  readonly topK?: number;
}

export { isJsonResult, isJsonStreamResult, jsonResultBrand };
export type { JsonResult, JsonStreamResult };

const sseFrameBrand: unique symbol = Symbol.for("oke.sse.frame");

/** One SSE frame — optional `id:` plus JSON `data:`, or a comment line. */
export interface SseFrame {
  readonly [sseFrameBrand]: true;
  readonly data: unknown;
  readonly id?: string;
  /** Comment body. When set and `data` is undefined, the encoder emits `: comment`. */
  readonly comment?: string;
}

/**
 * Brand a stream chunk so {@link encodeSseStream} can emit `id:`.
 *
 * @param data - JSON payload
 * @param id - Optional SSE id
 */
export function sseFrame(data: unknown, id?: string): SseFrame {
  return id !== undefined ? { [sseFrameBrand]: true, data, id } : { [sseFrameBrand]: true, data };
}

/**
 * SSE comment (`: keepalive`). Keeps a followed run from being idle-closed.
 *
 * @param text - Comment text
 */
export function sseComment(text: string): SseFrame {
  return { [sseFrameBrand]: true, data: undefined, comment: text };
}

/**
 * True when `value` is a branded SSE frame.
 *
 * @param value - Unknown
 */
export function isSseFrame(value: unknown): value is SseFrame {
  return typeof value === "object" && value !== null && (value as SseFrame)[sseFrameBrand] === true;
}

/**
 * Paginated JSON page — `data` is Flow `out`; `meta` is the HTTP pager.
 *
 * Pass this to {@link FxJson.with} instead of splitting the fields.
 */
export type JsonPage<T> = {
  readonly data: T;
  readonly meta: Record<string, unknown>;
};

/**
 * JSON response helpers. `fx.json.create` answers 201; `fx.json.ok` can carry
 * a top-level `meta` (Stripe-style `{ data, meta?, error }`);
 * `fx.json.empty` answers 204.
 * When the exposure declares `out`, the kernel projects the success value onto
 * that schema — `fx.json.create(row)` is enough; no Date→ISO mapper.
 */
export interface FxJson {
  /** 200 — body `{ data: value, meta?, error: null }`. */
  ok<T>(value: T, opts?: { readonly meta?: Record<string, unknown> }): JsonResult<T>;
  /**
   * 201 — body `{ data: value, error: null }`.
   * When the exposure declares `out`, the kernel projects `value` onto that
   * schema (Date → ISO-8601, extra keys stripped) so a store `row` is enough.
   */
  create<T>(value: T): JsonResult<T>;
  /** 204 — no body. */
  empty(): JsonResult<never>;
  /** 200 — body `{ data, meta, error: null }` from a {@link JsonPage}. */
  with<T>(page: JsonPage<T>): JsonResult<T>;
  /** 200 — body `{ data, meta, error: null }` (paginated lists). */
  with<T>(data: T, meta: Record<string, unknown>): JsonResult<T>;
  /**
   * 200 — `text/event-stream` of JSON `data:` frames, then `data: [DONE]`.
   * Pass {@link Fx.stream} or any async iterable of chunks.
   */
  stream(chunks: AsyncIterable<unknown>): JsonStreamResult;
}

/**
 * Build a branded 200 result with required `meta`.
 *
 * @param dataOrPage - Item array, or `{ data, meta }`
 * @param meta - Pager when using the two-arg form
 */
function jsonWith<T>(dataOrPage: T | JsonPage<T>, meta?: Record<string, unknown>): JsonResult<T> {
  if (meta !== undefined) {
    return { [jsonResultBrand]: true, status: 200, value: dataOrPage as T, meta } as JsonResult<T>;
  }
  if (
    typeof dataOrPage !== "object" ||
    dataOrPage === null ||
    !("data" in dataOrPage) ||
    !("meta" in dataOrPage)
  ) {
    throw new TypeError("fx.json.with: pass (data, meta) or ({ data, meta })");
  }
  const page = dataOrPage as JsonPage<T>;
  return {
    [jsonResultBrand]: true,
    status: 200,
    value: page.data,
    meta: page.meta,
  } as JsonResult<T>;
}

/**
 * Sync-load i18n catalogs only when `fx.t` runs.
 */
function loadMessages(): typeof import("../i18n/messages.ts") {
  return lazyRequire(`${import.meta.dir}/../i18n`, ["mes", "sages"].join(""));
}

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
 * Flow-facing read door to the Runs wide-event store.
 *
 * Declare `effects: { reads: ["runs"] }`. Powers native SLO checkers
 * (Clock + Channel) without a parallel `fx.metric` API.
 */
export interface FxRuns {
  /**
   * Run SQL against the Runs store (`FROM runs` for files/memory).
   *
   * @param sql - Driver SQL
   */
  query(sql: string): Promise<RunsRow[]>;
  /** Materialise all visible wide events (small stores / tests). */
  all(): Promise<WideEvent[]>;
  /**
   * Rolling P95 / success-rate stats for one flow over a window.
   *
   * @param flow - Flow name
   * @param windowMs - Lookback window (default 5 minutes)
   */
  window(flow: string, windowMs?: number): Promise<RunWindowStats>;
  /**
   * Evaluate Manifest-style SLO thresholds against a rolling window.
   *
   * @param flow - Flow name
   * @param slo - Availability / latency thresholds
   * @param windowMs - Lookback window (default 5 minutes)
   */
  checkSlo(
    flow: string,
    slo: {
      readonly availability?: string;
      readonly latency?: { readonly p95?: string; readonly p99?: string };
    },
    windowMs?: number,
  ): Promise<readonly SloBreach[]>;
}

/**
 * The `fx` context object — v1 surface.
 *
 * Implementations must be plain objects so tests can replace `fx` wholesale.
 */
export interface Fx {
  /**
   * Open a store handle for `ref` (capability checked on each op).
   *
   * When a {@link CreateFxOptions.storeRuntime} is bound and `ref` is a
   * facet declaration, returns the driver-backed handle for that facet.
   * String / `{ ref }` forms return the in-memory stub (tests).
   *
   * A `store.sql` whose `schema` is an OKModel schema returns the OKModel
   * client itself (`fx.store(db).tasks.find(…)`, `.tx`, `.page`, `.aggregate`):
   * inside the caller's tenant, guarded by the flow's effects, derived once per
   * run. Take the handles once with `const { tasks } = fx.store(db)`.
   *
   * @param ref - Store resource ref, named handle, or store declaration
   */
  store<S extends OkModelSchemaLike>(
    ref: SqlStoreDecl<S> & { readonly schema: S },
  ): ModelFxClient<S>;
  store(ref: SqlStoreDecl): SqlStoreHandle;
  store(ref: KvStoreDecl): KvStoreFxHandle;
  store(ref: FilesStoreDecl): FilesStoreFxHandle;
  store(ref: IndexStoreDecl): IndexStoreFxHandle;
  store(ref: NamedRef | { readonly ref: ResourceRef } | StoreDecl): FxStoreHandle;
  /**
   * Emit a signal (records `emit`).
   *
   * Pass a {@link SignalDecl} handle for compile-time payload checking.
   * A string name accepts `unknown` (runtime `schema` still applies).
   *
   * @param signal - Signal name or handle
   * @param payload - Payload
   * @param options - Optional emit options (`key` for per-key once ordering)
   */
  emit<T>(signal: SignalDecl<T>, payload?: T, options?: SignalEmitOptions): Promise<void>;
  emit(
    signal:
      | string
      | { readonly name: string; readonly version?: number; readonly delivery?: never },
    payload?: unknown,
    options?: SignalEmitOptions,
  ): Promise<void>;
  /**
   * Query dead-lettered messages for one signal (records `read` on `signal:<name>`).
   *
   * Requires a bound signal runtime and `effects.reads` including `signal:<name>`.
   *
   * @param signal - Signal name or handle
   */
  deadLetters<T>(signal: SignalDecl<T>): Promise<readonly DeadLetter<T>[]>;
  deadLetters(signal: NamedRef): Promise<readonly DeadLetter[]>;
  /**
   * Stream a read as SSE: every frame is the whole result `{ rows }`, sent at
   * start and again when the rows change. OKModel watches every table the
   * statement reads; the read runs through this client's scope and effects
   * (records `read` on `sql:<table>`).
   *
   * The table declares `watch: watch()` and the query has a `limit` (OKE1118).
   * A `Last-Event-ID` equal to the current snapshot's id skips the first frame.
   * Open reads are limited by `live` in `oke.config.ts` (OKE1119, HTTP 429).
   *
   * @param table - A table of `fx.store(db)`
   * @param opts - What `find` takes, and an optional resume id
   */
  live<T extends LiveTable>(
    table: T,
    opts: { readonly query: LiveQuery<T>; readonly afterId?: string },
  ): JsonStreamResult;
  /**
   * Stream a `delivery: "live"` signal as SSE (records `read` on `signal:<name>`).
   *
   * HTTP `Last-Event-ID` is applied when `opts.afterId` is omitted. A missing
   * cursor throws OKE1210; `JsonStreamResult.ready` turns that into HTTP 410.
   *
   * @param signal - Signal name or handle
   * @param opts - Payload filter and optional resume cursor
   */
  live<T>(
    signal: SignalDecl<T>,
    opts?: {
      readonly match?: (payload: T) => boolean;
      readonly afterId?: string;
    },
  ): JsonStreamResult;
  live(
    signal: NamedRef,
    opts?: {
      readonly match?: (payload: unknown) => boolean;
      readonly afterId?: string;
    },
  ): JsonStreamResult;
  /**
   * Call another flow (records `call`). Stub returns `undefined`.
   *
   * @param flow - Flow name or handle
   * @param input - Input payload
   */
  call<F extends NamedRef>(flow: F, input?: FxCallInput<F>): FxCallResult<F>;
  /**
   * Query the Runs wide-event store (records `read` on `"runs"`).
   * Requires a bound runs runtime and `effects.reads` including `"runs"`.
   */
  readonly runs: FxRuns;
  /** Clock surface. */
  readonly clock: FxClock;
  /** Vault surface — `fx.vault.get(secret)` and the adapter-backed mutations. */
  readonly vault: FxVault;
  /** Cache surface. */
  readonly cache: FxCache;
  /**
   * Send a channel template (records `send`).
   *
   * @param template - Template name or handle
   * @param opts - Recipient / data
   */
  send(template: NamedRef, opts?: FxSendOptions): Promise<{ ok: true }>;
  /**
   * Send a provider-managed SMS OTP (records `send` on `sms-otp`).
   *
   * @param opts - Recipient + requestId (+ lang / note / from)
   */
  sendOtp(opts: FxSendOtpOptions): Promise<{ ok: true }>;
  /**
   * Verify a provider-managed SMS OTP code (records `send` on `sms-otp`).
   *
   * @param opts - Recipient + requestId + code (+ lang / note / from)
   */
  verifyOtp(opts: FxVerifyOtpOptions): Promise<{ ok: true }>;
  /**
   * Deliver an app-owned OTP across declared channels (records `send` on `auth-otp`).
   *
   * @param opts - Channels, templates, addresses, OTP data
   */
  deliverOtp(opts: FxDeliverOtpOptions): Promise<{
    ok: true;
    channel: "sms" | "whatsapp" | "email";
  }>;
  /**
   * Ask an AI prompt (records `ask`). Stub returns `{}`.
   *
   * @param prompt - Prompt name or handle
   * @param input - Prompt input
   * @param opts - Model routing opts
   */
  ask(prompt: NamedRef, input?: unknown, opts?: FxAskOptions): Promise<Record<string, unknown>>;
  ask(
    prompt: NamedRef,
    input: unknown,
    opts: FxAskOptions & { readonly stream: true },
  ): AsyncIterable<AgUiEvent>;
  /**
   * Embed text via a named model (records `embed` — distinct from `ask`).
   * Returns the vector; does not write an index.
   *
   * @param model - Model name or handle
   * @param text - Text to embed
   */
  embed(model: NamedRef, text: string): Promise<readonly number[]>;
  /**
   * Similarity search over an index/embed (records `read` on the embed ref).
   *
   * @param embed - Index / embed name or handle
   * @param query - Query text or vector
   * @param opts - Search options
   */
  search(embed: NamedRef, query: unknown, opts?: FxSearchOptions): Promise<unknown[]>;
  /**
   * Outbound HTTP to an arbitrary URL (records `fetch` on the hostname).
   *
   * Unconditionally external (`kind: "third-party"`). Declare the hostname in
   * `effects.fetches`. Prefer wrapping inside {@link Fx.step}; use
   * {@link Fx.retry} only when the remote API is safe to repeat.
   *
   * @param url - Absolute URL (string or URL)
   * @param init - Standard `RequestInit`
   */
  fetch(url: string | URL, init?: RequestInit): Promise<Response>;
  /**
   * Run one declared decision. `$` carries `how` and `audited`.
   * Abstain mode makes each question value `T | null`.
   */
  decide<T>(decision: { name: string }, input: unknown): Promise<T>;
  /**
   * Resolve a pending agent tool approval (records nothing until the tool runs).
   *
   * First resolution wins. A later call returns a conflict failure.
   */
  readonly agent: {
    /**
     * @param id - Approval id from the interrupt
     * @param opts - Optional replacement args
     */
    approve(id: string, opts?: { readonly args?: unknown }): Promise<AgentApprovalResolveResult>;
    /**
     * @param id - Approval id from the interrupt
     * @param opts - Denial reason fed back to the model
     */
    deny(id: string, opts?: { readonly reason?: string }): Promise<AgentApprovalResolveResult>;
  };
  /**
   * Run a bounded AI agent (records `ask`).
   *
   * @param agent - Agent name or handle
   * @param input - Agent input (`{ message }`, `{ messages }`, or string)
   */
  run(agent: NamedRef, input?: unknown): Promise<unknown>;
  run(
    agent: NamedRef,
    input: unknown,
    opts: { readonly stream: true; readonly threadId?: string },
  ): AsyncIterable<AgUiEvent>;
  /**
   * Stream model tokens (records `ask`). Returns an async iterable of chunks.
   *
   * @param model - Model name or handle
   * @param opts - Prompt / data
   */
  stream(
    model: NamedRef,
    opts?: {
      readonly prompt?: string;
      readonly data?: unknown;
      readonly via?: readonly NamedRef[];
    },
  ): AsyncIterable<string>;
  /** Logger. */
  readonly log: FxLog;
  /**
   * Localized ICU message from registered `defineLocale` catalogs.
   * Falls back through the active locale → `i18n.default` → the key.
   *
   * Augment `Register` (`declare module "okengine"`) with `messages` for
   * key autocomplete and compile-time typos.
   *
   * @param key - Dot-separated message key
   * @param values - ICU values (interpolation, plurals, select, rich tags)
   */
  t(key: AppMessageKey, values?: MessageValues): string;
  /** Active locale for {@link Fx.t} and default channel sends. */
  readonly locale: string;
  /** HTTP `Last-Event-ID` on this request, when the client sent one. */
  readonly lastEventId?: string;
  /** Generate a unique id (OKID). */
  id(): string;
  /** User-plane auth principal. */
  readonly auth: FxAuth;
  /** Operator-plane principal. */
  readonly operator: FxOperator;
  /**
   * Read-only originating identity (audit / attribution).
   * On HTTP entry, tracks the resolved principal; across {@link Fx.call},
   * propagates explicitly — never copied into {@link Fx.auth}.
   */
  readonly principal: FxPrincipal;
  /**
   * The {@link Principal} this work runs as: built once per surface, read live
   * (a tenant switch shows at once). `fx.store(db)` takes its identity from it.
   */
  readonly identity: Principal;
  /** Active tenant. */
  readonly tenant: FxTenant;
  /**
   * Flow-boundary failure value (does not throw).
   *
   * Built-in helpers (`fx.fail.notFound`, `fx.fail.forbidden`, …) need no
   * `errors:` declaration. Domain codes still use `fx.fail("OutOfStock", data)`.
   */
  readonly fail: FailFn;
  /** JSON response helpers (status + Stripe-style envelope). */
  readonly json: FxJson;
  /**
   * Named durable step — never re-runs on journal replay.
   *
   * @param name - Step name
   * @param fn - Step body
   * @param opts - Optional `{ undo }` — durable compensation on terminal failure
   */
  step<T>(name: string, fn: () => T | Promise<T>, opts?: StepOptions<T>): Promise<T>;
  /**
   * Ambient abort signal for the current structured-concurrency branch.
   * Outside `all` / `race`, a never-aborted signal.
   */
  readonly signal: AbortSignal;
  /**
   * Resolved RLS identity for this invocation (`undefined` when bypassed,
   * operator-plane, or unauthenticated on an un-gated trigger). The live
   * query stack subscribes SSE streams under this exact stamp so per-event
   * visibility re-checks are Postgres-authoritative — identical to what a
   * read through {@link Fx.store} would see.
   */
  readonly rlsIdentity: import("../drivers/pg-rls.ts").RlsIdentity | undefined;
  /**
   * Run thunks in parallel. On first rejection, abort sibling branches and
   * rethrow. Pass thunks (not started Promises) so abort scopes exist first.
   *
   * @param thunks - Parallel work units
   */
  all<const T extends readonly unknown[]>(thunks: {
    readonly [K in keyof T]: FxThunk<T[K]>;
  }): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }>;
  /**
   * Race thunks. The first settle wins; losers are aborted.
   *
   * @param thunks - Competing work units
   */
  race<T>(thunks: ReadonlyArray<FxThunk<T>>): Promise<T>;
  /**
   * Retry a thunk with exponential backoff and optional full jitter.
   * Prefer wrapping inside {@link Fx.step} so durable replay skips completed work.
   *
   * @param fn - Operation
   * @param opts - Retry policy
   */
  retry<T>(fn: FxThunk<T>, opts?: FxRetryOptions): Promise<T>;
  /**
   * Scope a resource to `use` — `release` runs exactly once when `use`
   * settles or the ambient abort signal fires (e.g. a sibling `fx.race`
   * winner). Same-attempt cleanup; not journaled.
   *
   * @param acquire - Open the resource
   * @param release - Cleanup, always run
   * @param use - Work with the resource
   */
  using<A, T>(
    acquire: () => A | Promise<A>,
    release: (resource: A) => void | Promise<void>,
    use: (resource: A) => T | Promise<T>,
  ): Promise<T>;
}

/**
 * Dispatch target for {@link Fx.call}. Wired by the app so untriggered
 * flows execute through the same pipeline as triggered ones.
 */
export type FxCallHandler = (name: string, input: unknown) => Promise<unknown>;

/** Options for {@link createFx}. */
export interface CreateFxOptions {
  /** Flow id — used in capability error messages. */
  readonly flow: string;
  /** Declared effects that mint the capability token. */
  readonly effects?: Effects;
  /** Ledger to append to (created if omitted). */
  readonly ledger?: EffectLedger;
  /** Pre-built token (defaults from `flow` + `effects`). */
  readonly capability?: CapabilityToken;
  /** Injectable clock for timestamps / `fx.clock.now`. */
  readonly now?: () => number;
  /** Auth principal bag (key methods attach at create time). */
  readonly auth?: FxAuthIdentity;
  /** Shared API key store for {@link Fx.auth} key methods. */
  readonly apiKeyStore?: ApiKeyStore;
  /** Tenant registry (when `gate.auth.tenant` is on). */
  readonly tenantStore?: TenantStore;
  /** Session store for {@link Fx.auth.switchTenant}. */
  readonly sessions?: SessionStore;
  /** Session crypto for {@link Fx.auth.switchTenant}. */
  readonly sessionCrypto?: SessionCrypto;
  /** Manifest for tenant-role catalog validation. */
  readonly manifest?: Manifest | null;
  /** When true, tenant-scoped KV / vault defaults apply. */
  readonly tenantEnabled?: boolean;
  /**
   * When false, skip tenant-role scope union (tenant-unaware flow).
   * Default true when {@link tenantEnabled}.
   */
  readonly flowTenantScoped?: boolean;
  /** Current flow plane (tenant-role union is user-plane only). */
  readonly flowPlane?: "user" | "operator";
  /** Operator principal. */
  readonly operator?: FxOperator;
  /**
   * Frozen originating principal (e.g. propagated across {@link Fx.call}).
   * When omitted, {@link Fx.principal} tracks live {@link Fx.auth} / {@link Fx.operator}.
   */
  readonly principal?: FxPrincipal;
  /** Where the work came in. Default `http`. */
  readonly surface?: PrincipalSurface;
  /** Correlation id for {@link Fx.identity}. Default the run id. */
  readonly requestId?: string;
  /** Worker / Clock registration. Makes {@link Fx.identity} a `system:<handler>` principal. */
  readonly job?: JobIdentity;
  /** Tenant. */
  readonly tenant?: FxTenant;
  /** Secret name → value map for `fx.vault.get`. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Seed data for in-memory stores: ref → key → value. */
  readonly storeData?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Optional log sink (defaults to no-op). */
  readonly onLog?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  /**
   * Real `fx.call` dispatch. When omitted, calls are ledgered and return
   * `undefined` (v1 stub).
   */
  readonly callHandler?: FxCallHandler;
  /**
   * Optional store runtime (protocol drivers). When set, `fx.store(decl)`
   * opens driver-backed handles; string refs still use the in-memory stub
   * unless registered on the runtime.
   */
  readonly storeRuntime?: StoreRuntime;
  /**
   * Optional signal runtime. When set, `fx.emit` enrols through the
   * configured driver (postgres = same transaction as store writes).
   */
  readonly signalRuntime?: SignalRuntime;
  /**
   * Optional runs runtime. When set, `fx.runs` queries wide events for
   * native SLO checkers (Clock + Channel alerting).
   */
  readonly runsRuntime?: RunsRuntime;
  /**
   * Optional vault runtime. When set, `fx.vault.get` reads through it and
   * `fx.log` redacts loaded secret values automatically.
   */
  readonly vaultRuntime?: VaultRuntime;
  /**
   * Optional encrypted-at-rest Vault backend. Required by the `fx.vault`
   * mutation / introspection methods (`set`, `rotate`, `delete`, `list`,
   * `status`); reads never need it.
   */
  readonly vaultAdapter?: VaultAdapter;
  /**
   * Optional channel runtime. When set, `fx.send` delivers through it
   * (templates, consent, fallback chains, receipts).
   */
  readonly channelRuntime?: ChannelRuntime;
  /**
   * Optional AI runtime. When set, `fx.ask` routes through it.
   * Nondeterministic ⇒ journaling forced; auto-cache disabled.
   */
  readonly aiRuntime?: AiRuntime;
  /**
   * Optional run telemetry collector. When set, `fx.cache` and `fx.log`
   * accumulate dimensions / log lines for the wide-event runs store
   * with zero flow instrumentation.
   */
  readonly runTelemetry?: RunTelemetry;
  /**
   * This invocation's WideEvent / run id. Stamped onto `fx.emit` messages
   * as `parentRunId` so consuming Flows can join the trace chain.
   */
  readonly runId?: string;
  /**
   * Live-read limits of the app instance. The object's identity is the instance:
   * open reads are counted against it. Absent, only this `fx` is counted.
   */
  readonly liveLimits?: LiveConfig;
  /** Watch the request's credential; `end` runs when it expires or is revoked. */
  readonly watchPrincipal?: (end: () => void) => () => void;
  /** HTTP `Last-Event-ID` for {@link Fx.live} resume (tests may pass `opts.afterId`). */
  readonly lastEventId?: string;
  /** Reveal PII through the store runtime (requires `pii:reveal` upstream). */
  readonly revealPii?: boolean;
  /** Trigger gate names for RLS (`oke.gate` = first policy/public). */
  readonly rlsGateNames?: readonly string[];
  /** Skip RLS stamp (Operator / `bypassGates` / operator-plane flows). */
  readonly rlsBypass?: boolean;
  /** Forced bag (Console / Call API). Wins over {@link rlsGateNames}. */
  readonly rls?: import("../drivers/pg-rls.ts").RlsIdentity;
  /**
   * Active journal session when the flow is durable. Every `fx` call is
   * recorded; `step` / `sleep` replay from the journal on resume.
   */
  readonly journal?: JournalSession;
  /** When true (or when `journal` is set), journal every fx call. */
  readonly durable?: boolean;
  /**
   * i18n for {@link Fx.t}. When omitted, `fx.t` returns the key
   * (optionally with a JSON params suffix) — same as an empty catalog.
   */
  readonly i18n?: {
    readonly locale?: string;
    readonly defaultLocale?: string;
    readonly catalogs?: MessageCatalogs;
  };
}

/** Bundle returned by {@link createFxContext}. */
export interface FxContext {
  /** The context object passed into flows. */
  readonly fx: Fx;
  /** Effect ledger for this invocation. */
  readonly ledger: EffectLedger;
  /** Capability token enforcing declared effects. */
  readonly capability: CapabilityToken;
}

/**
 * Stamp prompt version, cost, and driver-supplied tokens onto run telemetry.
 * Cost and tokens are added only when the journal recorded a value greater
 * than zero — token-only drivers must not invent a $0 WideEvent field.
 *
 * @param telemetry - Per-run collector
 * @param runtime - AI runtime that just ran the ask
 * @param prompt - Resolved prompt name
 */
function stampAskTelemetry(
  telemetry: RunTelemetry | undefined,
  runtime: AiRuntime,
  prompt: string,
): void {
  if (!telemetry) return;
  const last = runtime.journal[runtime.journal.length - 1];
  const fromJournal = last?.prompt === prompt ? last : undefined;
  const version = fromJournal?.version ?? runtime.prompts.get(prompt)?.version;
  if (typeof version === "number") telemetry.promptVersion = version;
  const cost = fromJournal?.cost ?? 0;
  if (cost > 0) telemetry.cost += cost;
  const inputTokens = fromJournal?.inputTokens ?? 0;
  if (inputTokens > 0) telemetry.inputTokens += inputTokens;
  const outputTokens = fromJournal?.outputTokens ?? 0;
  if (outputTokens > 0) telemetry.outputTokens += outputTokens;
}

/**
 * Hostname for `fx.fetch` capability / ledger resource.
 *
 * @param href - Absolute URL string
 */
export function hostFromFetchUrl(href: string): string {
  return loadFxFetch().hostFromFetchUrl(href);
}

/**
 * Create an in-memory `fx` context (v1 stubs, full surface).
 *
 * @param options - Flow identity, declared effects, ledger, principals
 */
export function createFx(options: CreateFxOptions): Fx {
  return createFxContext(options).fx;
}

/**
 * Create `fx` plus its ledger and capability token.
 *
 * @param options - Same as {@link createFx}
 */
export function createFxContext(options: CreateFxOptions): FxContext {
  const ledger = options.ledger ?? createEffectLedger();
  const capability = options.capability ?? createCapabilityToken(options.flow, options.effects);
  const now = options.now ?? (() => Date.now());
  const secrets = options.secrets ?? {};
  const onLog = options.onLog;

  const stores = new Map<string, Map<string, unknown>>();
  for (const [ref, rows] of Object.entries(options.storeData ?? {})) {
    stores.set(ref, new Map(Object.entries(rows)));
  }
  const cacheStore = new Map<string, unknown>();

  // Computed stem — a static import would pin HMAC / api-keys on every createFx.
  const authBag = options.auth ?? { userId: null, scopes: new Set() };
  const keys = lazyRequire<typeof import("./fx-auth-keys.ts")>(
    import.meta.dir,
    ["fx", "auth", "keys"].join("-"),
  ).attach({
    auth: authBag,
    store: options.apiKeyStore,
    now,
    gated,
  });
  const auth: FxAuth = keys as FxAuth;
  const operator: FxOperator = options.operator ?? { id: null };
  const tenant: { id: string | null } = options.tenant ?? { id: null };
  const defaultLocale = options.i18n?.defaultLocale ?? "en";
  const locale = options.i18n?.locale ?? defaultLocale;
  const catalogs = options.i18n?.catalogs ?? {};
  const principal: FxPrincipal =
    options.principal ??
    ({
      get userId() {
        return auth.userId;
      },
      get operatorId() {
        return operator.id;
      },
      get scopes() {
        return auth.scopes;
      },
      get verified() {
        return auth.verified;
      },
      get plane() {
        if (operator.id) return "operator" as const;
        if (auth.userId) return "user" as const;
        return undefined;
      },
    } satisfies FxPrincipal);
  const journal = options.journal;
  const liveLimits = options.liveLimits ?? {};

  /** The Principal, rebuilt from the live bags on each read. */
  function identity(): Principal {
    return identityOf(
      options.surface ?? "http",
      options.requestId ?? options.runId ?? "",
      tenant.id,
      {
        userId: auth.userId,
        operatorId: operator.id,
        apiKeyId: auth.apiKeyId,
        scopes: auth.scopes,
      },
      options.job,
    );
  }

  function rlsInvokeContext(): { rls?: RlsIdentity } {
    if (options.rlsBypass === true) return {};
    if (options.rls) return { rls: options.rls };
    const stamp = dbContextOf(
      identity(),
      options.rlsGateNames ?? [],
      options.tenantEnabled === true,
    );
    return stamp ? { rls: stamp } : {};
  }

  async function gated<T>(
    kind: Parameters<CapabilityToken["assert"]>[0],
    resource: string,
    body: () => T | Promise<T>,
    externalOf?:
      | EffectExternal
      | ((result: T | undefined, error: unknown) => EffectExternal | undefined),
    stamp?: (result: T | undefined) => { readonly agentRunId?: string } | undefined,
  ): Promise<T> {
    const signal = currentAbortSignal();
    if (signal.aborted) throw abortError(signal.reason);
    capability.assert(kind, resource);
    const execute = () => recordEffect(ledger, kind, resource, now, body, externalOf, stamp);
    if (journal) {
      return journal.effect(kind, resource, execute);
    }
    return execute();
  }

  function stubStoreHandle(ref: ResourceRef): FxStubStoreHandle {
    const table = (): Map<string, unknown> => {
      let m = stores.get(ref);
      if (!m) {
        m = new Map();
        stores.set(ref, m);
      }
      // Snapshot before any dry-run touch so writes can be rolled back.
      touchDryRunStore(ref, m);
      return m;
    };

    return {
      ref,
      get(key: string): Promise<unknown> {
        return gated("read", ref, () => {
          const v = table().get(key);
          if (v === undefined || v === null) return null;
          // Clone during dry-run so in-place mutation cannot leak past rollback.
          return isDryRun() ? structuredClone(v) : v;
        });
      },
      set(key: string, value: unknown): Promise<void> {
        return gated("write", ref, () => {
          table().set(key, value);
        });
      },
      select(): Promise<unknown[]> {
        return gated("read", ref, () => {
          const values = [...table().values()];
          return isDryRun() ? values.map((v) => structuredClone(v)) : values;
        });
      },
      insert(row: Record<string, unknown>): Promise<{ id: string }> {
        return gated("write", ref, () => {
          const id = typeof row.id === "string" ? row.id : okid();
          table().set(id, { ...row, id });
          return { id };
        });
      },
      delete(key: string): Promise<boolean> {
        return gated("write", ref, () => table().delete(key));
      },
      /** Audit-plugin convenience (no-op on the stub). */
      async log(_ctx?: unknown): Promise<void> {
        /* stub */
      },
      /** Audit-plugin CLI convenience. */
      async exportCsv(): Promise<string> {
        return "";
      },
    };
  }

  function loadFxTenantStore(): {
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

  const tenantOn = options.tenantEnabled === true;

  function tenantVaultPath(name: string): string {
    if (!tenantOn) return name;
    return loadFxTenantStore().path(tenant.id, true, options.vaultRuntime?.contracts, name);
  }

  /**
   * The OKModel client of a store for this run: derived (scoped, then guarded)
   * once, and again only when the caller's tenant changes. Building the table
   * APIs costs about 4 µs a table, so a run that calls `fx.store(db)` ten times
   * pays for one derivation.
   */
  const modelClients = new Map<
    string,
    { readonly tenant: string | null; readonly client: object }
  >();
  function modelClientFor(runtime: StoreRuntime, decl: SqlStoreDecl): object {
    const tenantNow = options.tenantEnabled === true ? tenant.id : null;
    const hit = modelClients.get(decl.name);
    if (hit !== undefined && hit.tenant === tenantNow) return hit.client;
    const chunk = loadFxModelClient();
    const refuse = tenantTableRefuser(decl);
    const guard = chunk.createModelGuard({
      flow: options.flow,
      ...(refuse !== undefined ? { refuseTenantTable: refuse } : {}),
      storeRef: decl.ref,
      capability,
      tenant: () => (options.tenantEnabled === true ? tenant.id : null),
      principal: identity,
      ledger,
      now,
      journal,
    });
    const txOptions = {
      beginSignal: async () => options.signalRuntime?.bus?.begin(),
      lostCommit: runtime.lostCommit(),
    };
    const client = runtime.modelClient(decl, tenantNow, guard);
    if (client === undefined) throw new Error(`fx.store("${decl.ref}"): not an OKModel store`);
    chunk.wrapModelTx(client, txOptions);
    // `unscoped(reason)`: the explicit way across tenants. One call, a reason, the Principal
    // checked here and again on every call the returned client makes (the guard).
    Object.defineProperty(client, "unscoped", {
      configurable: true,
      enumerable: false,
      value: (reason: unknown): object => {
        const why = chunk.assertUnscopedAllowed(options.flow, identity(), reason);
        const across = runtime.modelClient(decl, tenantNow, guard, why);
        if (across === undefined) throw new Error(`fx.store("${decl.ref}"): not an OKModel store`);
        chunk.wrapModelTx(across, txOptions);
        return across;
      },
    });
    // A tenant-less job has the global tables only; a tenant table is OKE1840.
    const served =
      refuse !== undefined && tenantNow === null
        ? chunk.refuseTenantTablesOf(client, tenantTablesOf(decl), (table) => refuse(table))
        : client;
    modelClients.set(decl.name, { tenant: tenantNow, client: served });
    return served;
  }

  function tenantTablesOf(decl: SqlStoreDecl): ReadonlySet<string> {
    return lazyRequire<typeof import("./principal-tenant.ts")>(
      import.meta.dir,
      ["principal", "tenant"].join("-"),
    ).tenantTableNames(decl);
  }

  /**
   * A Signal worker, Clock, or CDC job with no tenant may use the global tables
   * of a store and is refused (OKE1840) only on a tenant table. The check is
   * per call and live: a tenant set by `fx.auth.switchTenant` lifts it. Returns
   * `undefined` when the run can never be such a job, so those pay nothing.
   *
   * @param decl - The `store.sql` the table belongs to
   * @returns Called with the table of each call (`undefined` for a statement with no known table)
   */
  function tenantTableRefuser(decl: SqlStoreDecl): ((table: unknown) => void) | undefined {
    if (options.tenantEnabled !== true || options.flowTenantScoped === false) return undefined;
    const surface = identity().surface;
    if (surface !== "worker" && surface !== "clock") return undefined;
    const chunk = () =>
      lazyRequire<typeof import("./principal-tenant.ts")>(
        import.meta.dir,
        ["principal", "tenant"].join("-"),
      );
    const tableLabel = (table: unknown): string | undefined => {
      if (typeof table === "string") return table;
      const t = table as { tableName?: unknown; name?: unknown } | null;
      const named = t?.tableName ?? t?.name;
      return typeof named === "string" ? named : undefined;
    };
    return (table) => {
      if (tenant.id !== null) return;
      const touches =
        table === undefined ? chunk().hasTenantTables(decl) : chunk().isTenantTable(decl, table);
      if (!touches) return;
      throwOke("TENANT_JOB_REQUIRED", {
        surface,
        handler: options.job?.handler ?? options.flow ?? "",
        table: tableLabel(table) ?? decl.name,
      });
    };
  }

  function storeHandle<S extends OkModelSchemaLike>(
    ref: SqlStoreDecl<S> & { readonly schema: S },
  ): ModelFxClient<S>;
  function storeHandle(ref: SqlStoreDecl): SqlStoreHandle;
  function storeHandle(ref: KvStoreDecl): KvStoreFxHandle;
  function storeHandle(ref: FilesStoreDecl): FilesStoreFxHandle;
  function storeHandle(ref: IndexStoreDecl): IndexStoreFxHandle;
  function storeHandle(ref: NamedRef | { readonly ref: ResourceRef } | StoreDecl): FxStoreHandle;
  function storeHandle(
    ref: NamedRef | { readonly ref: ResourceRef } | StoreDecl,
  ): FxStoreHandle | object {
    const runtime = options.storeRuntime;
    if (typeof ref === "object" && ref !== null && "facet" in ref) {
      const decl = ref;
      // SQL physics cannot run on the in-memory stub (insert(table).values ≠ stub insert(row)).
      // Without a runtime, fail loudly — never return a stub missing upsert/select/….
      if (!runtime) {
        if (decl.facet === "sql") {
          throw new Error(
            `fx.store("${decl.ref}"): no store runtime — boot the app (stores / flow effects) before using SQL handles`,
          );
        }
        return stubStoreHandle(decl.ref);
      }
      if (decl.facet === "sql" && isOkModelSchema(decl.schema)) {
        return modelClientFor(runtime, decl) as unknown as FxStoreHandle;
      }
      const cache: { handle?: StoreHandle } = {};
      const open = async () => {
        if (!cache.handle) {
          cache.handle = await runtime.open(decl, {
            effects: options.effects ?? {},
            revealPii: options.revealPii,
            ...rlsInvokeContext(),
          });
        }
        return cache.handle;
      };

      if (decl.facet === "sql") {
        const refuse = tenantTableRefuser(decl);
        return loadFxSql().createGatedSqlHandle({
          decl,
          open: async () => (await open()) as SqlStoreHandle,
          gated,
          capability,
          ...(refuse !== undefined ? { refuseTenantTable: refuse } : {}),
          ask: (model, input) => fx.ask(model, input),
          beginSignal: async () => {
            const bus = options.signalRuntime?.bus;
            if (!bus) return undefined;
            return bus.begin();
          },
        });
      }

      if (decl.facet === "files") {
        const ref = decl.ref;
        return runtime.openFilesFx(
          decl as Extract<StoreDecl, { facet: "files" }>,
          {
            effects: options.effects ?? {},
            revealPii: options.revealPii,
            ...rlsInvokeContext(),
          },
          {
            gate: gated,
            refuseDryRunWrite: () => {
              if (isDryRun()) {
                throw new DryRunWriteIsolationError(
                  `Driver-backed store "${ref}" cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.`,
                );
              }
            },
          },
        );
      }

      // KV / index — thin gated wrappers preserving driver methods.
      const baseRef = decl.ref;
      return new Proxy({} as StoreHandle, {
        get(_t, prop) {
          if (prop === "ref") return baseRef;
          if (prop === "then") return undefined;
          if (prop === "driverId") {
            const opened = cache.handle;
            if (opened && "driverId" in opened) return opened.driverId;
            if (decl.facet === "index") return runtime.indexDriverId ?? "memory";
            if (decl.facet === "kv") return runtime.kvDriverId ?? "memory";
            return "memory";
          }
          const isRead = prop === "get" || prop === "search" || prop === "list" || prop === "ttlMs";
          return (...args: unknown[]) =>
            gated(
              isRead ? "read" : "write",
              baseRef,
              async () => {
                if (!isRead && isDryRun()) {
                  throw new DryRunWriteIsolationError(
                    `Driver-backed store "${baseRef}" cannot isolate writes during dry-run; dry-run refused rather than risk a double-write.`,
                  );
                }
                const h = await open();
                const fn = (h as unknown as Record<string | symbol, unknown>)[prop];
                if (typeof fn !== "function") return undefined;
                return (fn as (...a: unknown[]) => unknown).apply(h, args);
              },
              () => {
                const opened = cache.handle;
                if (opened && typeof opened === "object" && "external" in opened) {
                  return (opened as { external?: EffectExternal }).external;
                }
                return undefined;
              },
            );
        },
      });
    }
    return stubStoreHandle(resolveStoreRef(ref as NamedRef | { readonly ref: ResourceRef }));
  }

  const clock: FxClock = {
    now,
    ago(duration: string): number {
      return now() - parseDurationMs(duration);
    },
    fromNow(duration: string): number {
      return now() + parseDurationMs(duration);
    },
    duration(duration: string): number {
      return parseDurationMs(duration);
    },
    async sleep(label: string, duration: string): Promise<void> {
      if (journal) {
        await journal.sleep(label, duration, parseDurationMs);
        return;
      }
      /* non-durable: resolve immediately (tests / sync flows) */
      void label;
      void duration;
    },
  };

  const aiDisablesCache = options.aiRuntime?.autoCacheDisabled === true;
  const telemetry = options.runTelemetry;
  if (telemetry) {
    lazyRequire<{ bindDecisionLabelTelemetry(telemetry: RunTelemetry): void }>(
      `${import.meta.dir}/../elements/ai/decisions`,
      ["lab", "els"].join(""),
    ).bindDecisionLabelTelemetry(telemetry);
  }

  const cache: FxCache = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      if (aiDisablesCache) return undefined;
      if (cacheStore.has(key)) {
        if (telemetry) telemetry.cacheHits += 1;
        return cacheStore.get(key) as T | undefined;
      }
      if (telemetry) telemetry.cacheMisses += 1;
      return undefined;
    },
    async set(key: string, value: unknown, _ttl?: string): Promise<void> {
      if (aiDisablesCache) return;
      cacheStore.set(key, value);
    },
    async getOrSet<T>(key: string, _ttl: string, produce: () => T | Promise<T>): Promise<T> {
      if (aiDisablesCache) return await produce();
      if (cacheStore.has(key)) {
        if (telemetry) telemetry.cacheHits += 1;
        return cacheStore.get(key) as T;
      }
      if (telemetry) telemetry.cacheMisses += 1;
      const value = await produce();
      cacheStore.set(key, value);
      return value;
    },
  };

  function redactLog(
    message: string,
    data?: Record<string, unknown>,
  ): { message: string; data?: Record<string, unknown> } {
    const vault = options.vaultRuntime;
    // Redacted<T> never yields the real value, but replace instances with a
    // placeholder so payloads stay plain JSON (and never re-wrap on replay).
    const maskedData = data ? maskRedactedDeep(data) : undefined;
    if (!vault) return { message, data: maskedData };
    const safeMessage = vault.redactString(message);
    const safeData = maskedData ? (vault.redact(maskedData) as Record<string, unknown>) : undefined;
    return { message: safeMessage, data: safeData };
  }

  function emitLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>,
  ): void {
    const r = redactLog(message, data);
    if (telemetry) {
      telemetry.logs.push({
        level,
        message: r.message,
        ...(r.data !== undefined ? { data: r.data } : {}),
        at: now(),
      });
    }
    onLog?.(level, r.message, r.data);
  }

  const log: FxLog = {
    debug(message, data) {
      emitLog("debug", message, data);
    },
    info(message, data) {
      emitLog("info", message, data);
    },
    warn(message, data) {
      emitLog("warn", message, data);
    },
    error(message, data) {
      emitLog("error", message, data);
    },
  };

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

  const runsSurface: FxRuns = {
    query(sql) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.query requires a bound runs runtime (oke({ runs }))");
        }
        return options.runsRuntime.query(sql);
      });
    },
    all() {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.all requires a bound runs runtime (oke({ runs }))");
        }
        return options.runsRuntime.all();
      });
    },
    async window(flowName, windowMs = 5 * 60_000) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.window requires a bound runs runtime (oke({ runs }))");
        }
        const { windowStatsForFlow } = await loadRunsWindow();
        const events = await options.runsRuntime.all();
        return windowStatsForFlow(events, flowName, now(), windowMs);
      });
    },
    async checkSlo(flowName, slo, windowMs = 5 * 60_000) {
      return gated("read", RUNS_RESOURCE, async () => {
        if (!options.runsRuntime) {
          throw new Error("fx.runs.checkSlo requires a bound runs runtime (oke({ runs }))");
        }
        const { windowStatsForFlow, evaluateSloBreaches } = await loadRunsWindow();
        const events = await options.runsRuntime.all();
        const stats = windowStatsForFlow(events, flowName, now(), windowMs);
        return evaluateSloBreaches(stats, slo);
      });
    },
  };

  async function resolveAgentDecision(
    id: string,
    decision: {
      readonly decision: "approve" | "deny";
      readonly args?: unknown;
      readonly reason?: string;
    },
  ): Promise<AgentApprovalResolveResult> {
    const runtime = options.aiRuntime;
    if (!runtime?.resolveApproval) return { ok: false, status: 404 };
    const approver = auth.userId ?? operator.id;
    return runtime.resolveApproval(
      id,
      {
        decision: decision.decision,
        tenant: tenant.id,
        ...(decision.args !== undefined ? { args: decision.args } : {}),
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        ...(approver ? { approver } : {}),
      },
      {
        auth: {
          userId: auth.userId,
          scopes: auth.scopes,
          verified: auth.verified,
        },
        operator: { id: operator.id },
      },
    );
  }

  const fx: Fx = {
    store: storeHandle,
    runs: runsSurface,
    emit(signal: NamedRef, payload?: unknown, emitOptions?: SignalEmitOptions) {
      const name = resolveName(signal);
      return gated("emit", name, async () => {
        const who = identity();
        const merged: SignalEmitOptions = {
          origin: { principal: who.id, tenant: who.tenant, request: who.request },
          ...emitOptions,
          ...(options.runId !== undefined && emitOptions?.parentRunId === undefined
            ? { parentRunId: options.runId }
            : {}),
        };
        const pending = currentSignalTransaction();
        if (pending) {
          await pending.emit(name, payload, merged);
          return;
        }
        if (options.signalRuntime) {
          await options.signalRuntime.emit(name, payload, merged);
        }
      });
    },
    deadLetters(signal: NamedRef) {
      const name = resolveName(signal);
      return gated("read", signalReadRef(name), async () => {
        if (!options.signalRuntime) {
          throw new Error("fx.deadLetters requires a bound signal runtime");
        }
        return options.signalRuntime.deadLetters(name);
      });
    },
    live(
      signal: unknown,
      opts?: {
        readonly match?: (payload: unknown) => boolean;
        readonly afterId?: string;
        readonly query?: unknown;
      },
    ) {
      // A table of the client (`find`) is a live read; a signal has a name only.
      if (typeof (signal as { find?: unknown } | null)?.find === "function" || opts?.query) {
        return loadFxLiveStream().createLiveReadStream({
          table: signal,
          query: opts?.query,
          afterId: opts?.afterId ?? options.lastEventId,
          principal:
            auth.userId !== null
              ? `user:${auth.userId}`
              : auth.apiKeyId
                ? `key:${auth.apiKeyId}`
                : operator.id !== null
                  ? `operator:${operator.id}`
                  : null,
          limits: liveLimits,
          watchPrincipal: options.watchPrincipal,
        }) as JsonStreamResult;
      }
      return loadFxLiveStream().createLiveStream({
        name: resolveName(signal as NamedRef),
        afterId: opts?.afterId ?? options.lastEventId,
        match: opts?.match,
        gated,
        signalRuntime: options.signalRuntime,
        watchPrincipal: options.watchPrincipal,
      }) as JsonStreamResult;
    },
    call<F extends NamedRef>(flow: F, input?: FxCallInput<F>): FxCallResult<F> {
      const name = resolveName(flow);
      return gated("call", name, async () => {
        if (isMcpToolRef(name)) {
          if (!options.aiRuntime) {
            throw new Error(`fx.call: AI runtime is not configured for MCP tool "${name}"`);
          }
          return options.aiRuntime.callMcp(name, input, currentAbortSignal());
        }
        if (options.callHandler) {
          return options.callHandler(name, input);
        }
        return undefined;
      }) as FxCallResult<F>;
    },
    clock,
    vault: vaultSurface,
    cache,
    send(template, opts) {
      const name = resolveName(template);
      let sendExternal: EffectExternal | undefined;
      return gated(
        "send",
        name,
        async () => {
          // Dry-run: record "would have fired" — never contact a real channel
          // (console §9.1 · §9.3 · §9.4).
          if (isDryRun()) {
            recordWouldHaveFired("send", name);
            return { ok: true as const };
          }
          if (options.channelRuntime) {
            const result = await options.channelRuntime.send(name, {
              to: opts?.to ?? "",
              data: opts?.data,
              via: opts?.via?.map(resolveName),
              locale: opts?.locale ?? locale,
              profileLocale: opts?.profileLocale,
              acceptLanguage: opts?.acceptLanguage,
            });
            sendExternal = result.external;
            return { ok: result.ok as true };
          }
          return { ok: true as const };
        },
        () => sendExternal,
      );
    },
    sendOtp(opts) {
      return gated("send", "sms-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "sms-otp");
          return { ok: true as const };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.sendOtp needs a bound Channel — declare channel and set drivers.channel.sms (e.g. taqnyat)",
          );
        }
        await options.channelRuntime.sendOtp({
          to: opts.to,
          requestId: opts.requestId,
          ...(opts.lang ? { lang: opts.lang } : {}),
          ...(opts.note ? { note: opts.note } : {}),
          ...(opts.from ? { from: opts.from } : {}),
        });
        return { ok: true as const };
      });
    },
    verifyOtp(opts) {
      return gated("send", "sms-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "sms-otp");
          return { ok: true as const };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.verifyOtp needs a bound Channel — declare channel and set drivers.channel.sms (e.g. taqnyat)",
          );
        }
        await options.channelRuntime.verifyOtp({
          to: opts.to,
          requestId: opts.requestId,
          code: opts.code,
          ...(opts.lang ? { lang: opts.lang } : {}),
          ...(opts.from ? { from: opts.from } : {}),
          ...(opts.note ? { note: opts.note } : {}),
        });
        return { ok: true as const };
      });
    },
    deliverOtp(opts) {
      return gated("send", "auth-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "auth-otp");
          return { ok: true as const, channel: opts.only ?? opts.channels[0] ?? "email" };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.deliverOtp needs a bound Channel — declare channel templates and drivers for the configured media",
          );
        }
        const result = await options.channelRuntime.deliverOtp({
          channels: opts.channels,
          templates: opts.templates,
          ...(opts.email ? { email: opts.email } : {}),
          ...(opts.phone ? { phone: opts.phone } : {}),
          data: opts.data,
          ...(opts.locale ? { locale: opts.locale } : {}),
          ...(opts.only ? { only: opts.only } : {}),
        });
        return { ok: true as const, channel: result.channel };
      });
    },
    ask: function (prompt, input, opts) {
      const name = resolveName(prompt);
      if (opts?.stream) {
        return (async function* () {
          await gated("ask", name, async () => undefined);
          if (isDryRun()) {
            recordWouldHaveFired("ask", name);
            return;
          }
          if (!options.aiRuntime) {
            throw new Error(`fx.ask: AI runtime is not configured for prompt "${name}"`);
          }
          const local = new AbortController();
          const unlink = linkAbort(currentAbortSignal(), local);
          try {
            const events = await withAbortSignal(local.signal, () =>
              options.aiRuntime!.streamAsk(name, input, {
                via: opts.via?.map(resolveName),
                ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
                tools: opts.tools?.map(resolveName),
                maxSteps: opts.maxSteps,
                callTool: (tool, toolInput) => fx.call(tool, toolInput),
              }),
            );
            yield* events;
          } finally {
            unlink();
            if (!local.signal.aborted) local.abort();
          }
        })();
      }
      return gated(
        "ask",
        name,
        async () => {
          // Dry-run: stub the model call the same way as send.
          if (isDryRun()) {
            recordWouldHaveFired("ask", name);
            return {};
          }
          if (options.aiRuntime) {
            try {
              return await options.aiRuntime.ask(name, input, {
                via: opts?.via?.map(resolveName),
                ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
                tools: opts?.tools?.map(resolveName),
                maxSteps: opts?.maxSteps,
                // Host fx.call — same capability / ledger / Runs path as any call.
                callTool: (tool, toolInput) => fx.call(tool, toolInput),
              });
            } finally {
              stampAskTelemetry(telemetry, options.aiRuntime, name);
            }
          }
          throw new Error(`fx.ask: AI runtime is not configured for prompt "${name}"`);
        },
        () => options.aiRuntime?.lastExternal,
      );
    } as Fx["ask"],
    embed(model, text) {
      const name = resolveName(model);
      return gated(
        "embed",
        name,
        async () => {
          if (isDryRun()) {
            recordWouldHaveFired("embed", name);
            return [];
          }
          if (options.aiRuntime && typeof options.aiRuntime.embedVector === "function") {
            return options.aiRuntime.embedVector(name, text);
          }
          throw new Error(`fx.embed: AI runtime is not configured for model "${name}"`);
        },
        () => options.aiRuntime?.lastExternal,
      );
    },
    search(embed, query, opts) {
      const name = resolveName(embed);
      return gated("read", name, async () => {
        if (options.aiRuntime && "search" in options.aiRuntime) {
          const searchFn = (
            options.aiRuntime as {
              search?: (
                embed: string,
                query: unknown,
                opts?: FxSearchOptions,
              ) => Promise<unknown[]>;
            }
          ).search;
          if (typeof searchFn === "function") {
            return searchFn(name, query, opts);
          }
        }
        // Deterministic stub for tests without an index driver.
        if (typeof query === "string" && query.length > 0) {
          return [{ id: "stub", score: 1, text: query, topK: opts?.topK ?? 5 }];
        }
        return [];
      });
    },
    fetch(url, init) {
      return loadFxFetch().runFxFetch(gated, url, init);
    },
    decide<T>(decision: { name: string }, input: unknown) {
      return loadFxDecide().runFxDecide({
        gated,
        journal: options.journal,
        signal: currentAbortSignal(),
        now,
        runId: options.runId,
        tenantId: tenant.id,
        getSecret: async (secretName) => {
          const value = await gatedSecret(secretName, async () => secrets[secretName]);
          return typeof value === "string" && value.length > 0 ? value : undefined;
        },
        decision,
        input,
      }) as Promise<T>;
    },
    agent: {
      approve(id, opts) {
        return resolveAgentDecision(id, { decision: "approve", args: opts?.args });
      },
      deny(id, opts) {
        return resolveAgentDecision(id, { decision: "deny", reason: opts?.reason });
      },
    },
    run: function (agent, input, opts?: { readonly stream?: boolean; readonly threadId?: string }) {
      const name = resolveName(agent);
      const turn = agentTurn(input);
      if (opts?.stream) {
        let inner: (AsyncIterable<AgUiEvent> & { readonly result?: Promise<unknown> }) | undefined;
        let heldRunId: string | undefined;
        let markRun: () => void = () => undefined;
        const heldReady = new Promise<void>((resolve) => {
          markRun = resolve;
        });
        const gen = (async function* () {
          if (!options.aiRuntime) {
            await gated("ask", name, async () => {
              throw new Error(`fx.run: AI runtime is not configured for agent "${name}"`);
            });
            return;
          }
          const local = new AbortController();
          const unlink = linkAbort(currentAbortSignal(), local);
          try {
            await withAbortSignal(local.signal, async () => {
              // The inner tool loop journals each step. Recording the whole
              // stream as one ask effect would replay the run id and skip
              // the parked tool.
              capability.assert("ask", name);
              const events = await options.aiRuntime!.streamAgent(name, {
                ...turn,
                ...(opts.threadId !== undefined ? { threadId: opts.threadId } : {}),
                gates: (options.rlsGateNames ?? []).filter((gate) => gate !== "public"),
                userId: auth.userId,
                operatorId: operator.id,
                ...(options.journal ? { journal: options.journal } : {}),
                ...(options.flow !== undefined ? { flow: options.flow } : {}),
                tenantId: tenant.id,
                auth: {
                  userId: auth.userId,
                  scopes: auth.scopes,
                  verified: auth.verified,
                },
                callTool: (tool, toolInput) => fx.call(tool, toolInput),
                recordCall: (tool, runId) => {
                  void gated(
                    "call",
                    tool,
                    async () => runId,
                    undefined,
                    (id) =>
                      typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined,
                  );
                },
                onRunId(id) {
                  heldRunId = id;
                  markRun();
                },
              });
              inner = events as AsyncIterable<AgUiEvent> & {
                readonly result?: Promise<unknown>;
              };
              const settled = inner.result?.then(
                () => undefined,
                () => undefined,
              );
              await Promise.race([heldReady, settled ?? Promise.resolve()]);
              await recordEffect(
                ledger,
                "ask",
                name,
                now,
                async () => heldRunId,
                undefined,
                (id) => (typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined),
              );
            });
            if (inner) yield* inner;
          } finally {
            unlink();
            if (!local.signal.aborted) local.abort();
          }
        })();
        Object.defineProperty(gen, "result", {
          enumerable: true,
          get() {
            return inner?.result;
          },
        });
        return gen;
      }
      return gated(
        "ask",
        name,
        async () => {
          if (options.aiRuntime) {
            return options.aiRuntime.runAgent(name, {
              ...turn,
              gates: (options.rlsGateNames ?? []).filter((gate) => gate !== "public"),
              userId: auth.userId,
              operatorId: operator.id,
              ...(options.journal ? { journal: options.journal } : {}),
              ...(options.flow !== undefined ? { flow: options.flow } : {}),
              tenantId: tenant.id,
              auth: {
                userId: auth.userId,
                scopes: auth.scopes,
                verified: auth.verified,
              },
              callTool: (tool, toolInput) => fx.call(tool, toolInput),
              recordCall: (tool, runId) => {
                void gated(
                  "call",
                  tool,
                  async () => runId,
                  undefined,
                  (id) =>
                    typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined,
                );
              },
            });
          }
          return { ok: true, steps: 0, denials: [], output: input };
        },
        undefined,
        (result) => {
          if (!result || typeof result !== "object" || !("runId" in result)) return undefined;
          const id = (result as { runId?: unknown }).runId;
          return typeof id === "string" && id.length > 0 ? { agentRunId: id } : undefined;
        },
      );
    } as Fx["run"],
    stream(model, opts) {
      const name = resolveName(model);
      const chunks = (async function* () {
        await gated("ask", name, async () => undefined);
        if (isDryRun()) {
          recordWouldHaveFired("ask", name);
          return;
        }
        if (!options.aiRuntime) {
          throw new Error(`fx.stream: AI runtime is not configured for model "${name}"`);
        }
        // One cancellation channel: ambient ALS signal (Prompt 57) + local
        // controller aborted when the consumer stops iterating.
        const ambient = currentAbortSignal();
        const local = new AbortController();
        const unlink = linkAbort(ambient, local);
        try {
          for await (const text of options.aiRuntime.stream(name, {
            prompt: opts?.prompt,
            data: opts?.data,
            signal: local.signal,
            via: opts?.via?.map(resolveName),
          })) {
            if (local.signal.aborted) break;
            yield text;
          }
        } finally {
          unlink();
          if (!local.signal.aborted) local.abort();
        }
      })();
      return chunks;
    },
    log,
    t(key, values) {
      return loadMessages().translate({
        locale,
        defaultLocale,
        catalogs,
        key,
        values,
      });
    },
    locale,
    lastEventId: options.lastEventId,
    id() {
      return okid();
    },
    auth,
    operator,
    principal,
    get identity() {
      return identity();
    },
    tenant,
    fail: loadFail(),
    json: {
      ok<T>(value: T, opts?: { readonly meta?: Record<string, unknown> }): JsonResult<T> {
        return {
          [jsonResultBrand]: true,
          status: 200,
          value,
          ...(opts?.meta !== undefined ? { meta: opts.meta } : {}),
        } as JsonResult<T>;
      },
      create<T>(value: T): JsonResult<T> {
        return { [jsonResultBrand]: true, status: 201, value } as JsonResult<T>;
      },
      empty(): JsonResult<never> {
        return { [jsonResultBrand]: true, status: 204 } as JsonResult<never>;
      },
      with: jsonWith,
      stream(chunks) {
        const carrier = {
          [jsonResultBrand]: true,
          kind: "stream" as const,
          status: 200 as const,
          chunks,
        };
        Object.defineProperty(carrier, "result", {
          enumerable: true,
          get() {
            if (chunks && typeof chunks === "object" && "result" in chunks) {
              return (chunks as { readonly result?: Promise<unknown> }).result;
            }
            return undefined;
          },
        });
        return carrier as JsonStreamResult;
      },
    },
    async step<T>(name: string, fn: () => T | Promise<T>, opts?: StepOptions<T>): Promise<T> {
      if (journal) {
        return journal.step(name, fn, opts);
      }
      return await fn();
    },
    get signal(): AbortSignal {
      return currentAbortSignal();
    },
    get rlsIdentity() {
      return rlsInvokeContext().rls;
    },
    all(thunks) {
      return loadConcurrency().fxAll(thunks);
    },
    race(thunks) {
      return loadConcurrency().fxRace(thunks);
    },
    retry(fn, opts) {
      return loadConcurrency().fxRetry(fn, opts);
    },
    using(acquire, release, use) {
      return loadConcurrency().fxUsing(acquire, release, use);
    },
  };

  if (options.tenantStore !== undefined || options.tenantEnabled === true) {
    lazyRequire<{
      install: (
        bag: { auth: FxAuthIdentity; store: (ref: never) => object },
        ctx: {
          readonly tenantId: string | null;
          readonly options: typeof options;
          readonly now: () => number;
          readonly gated: typeof gated;
        },
      ) => void;
    }>(import.meta.dir, ["fx", "tenant", "store"].join("-")).install(fx, {
      tenantId: tenant.id,
      options,
      now,
      gated,
    });
  }

  return { fx, ledger, capability };
}
