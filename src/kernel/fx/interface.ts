/**
 * The `Fx` surface every Flow receives.
 *
 * @module
 */

import type { JournalStepOptions } from "../journal.ts";
import type { OkModelSchemaLike } from "../../elements/store/okmodel-schema.ts";
import type {
  SqlStoreDecl,
  SqlStoreHandle,
  KvStoreDecl,
  KvStoreFxHandle,
  FilesStoreDecl,
  FilesStoreFxHandle,
  IndexStoreDecl,
  IndexStoreFxHandle,
  StoreDecl,
} from "../../elements/store.ts";
import type { ModelFxClient } from "../../elements/store/okmodel-client.ts";
import type { NamedRef, FxCallInput, FxCallResult } from "./refs.ts";
import type { ResourceRef } from "../../manifest/types.ts";
import type { FxStoreHandle, FxClock, FxCache, FxLog } from "./handles.ts";
import type { SignalDecl } from "../../elements/signal.ts";
import type { SignalEmitOptions, DeadLetter } from "../../drivers/signal-types.ts";
import type {
  LiveTable,
  LiveQuery,
  FxSendOptions,
  FxSendOtpOptions,
  FxVerifyOtpOptions,
  FxDeliverOtpOptions,
  FxAskOptions,
  FxSearchOptions,
} from "./call-options.ts";
import type { JsonStreamResult } from "../json-result.ts";
import type { FxRuns } from "./runs.ts";
import type { FxVault } from "./vault.ts";
import type { AgUiEvent } from "../../elements/ai/events.ts";
import type { AgentApprovalResolveResult } from "../../elements/ai/approval.ts";
import type { AppMessageKey, MessageValues } from "../../i18n/types.ts";
import type { FxAuth, FxOperator, FxPrincipal, FxTenant } from "./principal.ts";
import type { Principal } from "../principal.ts";
import type { FailFn } from "../errors.ts";
import type { FxJson } from "./json.ts";
import type { FxThunk, FxRetryOptions } from "../concurrency.ts";

/** Options for {@link Fx.step} — see {@link JournalStepOptions}. */
export type StepOptions<T> = JournalStepOptions<T>;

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
   * @param options - Optional emit options (`key` for per-key once ordering,
   *   `idempotencyKey` so a second emit of the same message is skipped)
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
  readonly rlsIdentity: import("../../drivers/pg-rls.ts").RlsIdentity | undefined;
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
