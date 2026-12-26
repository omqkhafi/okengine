/**
 * Public types of the app shell — options, execute result, and {@link OkeApp}.
 *
 * @module
 */

import { type JobIdentity, type PrincipalSurface } from "../principal.ts";
import type { SignalMeta } from "../../drivers/signal-types.ts";
import type { CompiledRoute } from "../../compiler/aot.ts";
import {
  type AppRouteMap,
  type RoutesFromAdoptArgs,
  type RoutesFromNamespace,
} from "../adopt-routes.ts";
import type { BootOptions, BootResult, ElementRuntimes } from "../boot.ts";
import type { CapabilityToken } from "../capability.ts";
import type { AppAuthBinding } from "../auth-resolve.ts";
import type { ApiKeyStore } from "../../auth/api-keys.ts";
import type { IdentityStore } from "../../auth/identity.ts";
import type { GateOptions } from "../../elements/gate/config.ts";
import type { AnyFlowDef } from "../flow.ts";
import type { CreateFxOptions, Fx, FxAuth, FxOperator, FxPrincipal, NamedRef } from "../fx.ts";
import {
  type HookFn,
  type HookStage,
  type InvocationContext,
  type PipelineResult,
} from "../hooks.ts";
import type { Binding } from "../on.ts";
import type { ResolvedPrincipal } from "../pipeline.ts";
import type { AccumulateDecorations } from "../plug.ts";
import type { PluginCapabilities, PluginDef } from "../plugin.ts";
import type { PluginRegistry } from "../registry.ts";
import { type Router, type RouterPreset } from "../router.ts";
import type { Trigger } from "../triggers.ts";
import type { CdcPayload } from "../cdc-payload.ts";

/** Options for {@link oke}. */
export interface OkeOptions {
  /** Application name (Manifest `app`). */
  readonly name: string;
  /** Router preset — `default` (RegExp+Trie) or `edge` (Linear+Trie). */
  readonly router?: RouterPreset;
  /**
   * AoT compile per-route parse/validate handlers (`new Function`).
   * Set `false` on eval-restricted runtimes (Cloudflare / some edge).
   * Default `true`.
   */
  readonly aot?: boolean;
  /**
   * Extra bindings. Combined with the global {@link on} registry unless
   * {@link OkeOptions.registry} is `"ignore"` — then this is the only source.
   */
  readonly bindings?: readonly Binding[];
  /**
   * How the global {@link on} registry is treated at construction.
   *
   * - `"consume"` (default) — adopt registered bindings, then clear the
   *   registry so a later {@link oke} in the same process cannot inherit
   *   this app's flows.
   * - `"keep"` — adopt registered bindings and leave the registry intact
   *   (legacy behavior).
   * - `"ignore"` — adopt only {@link OkeOptions.bindings}; the registry is
   *   neither read nor cleared (embedding / Console).
   */
  readonly registry?: "consume" | "keep" | "ignore";
  /** Base fx options applied to every invocation. */
  readonly fx?: Omit<CreateFxOptions, "flow" | "effects" | "capability">;
  /**
   * Optional runs store, or create options for one. When set, every
   * execution is recorded as one wide event with zero flow instrumentation.
   * After {@link OkeApp.boot}, `bootResult.runs` takes precedence.
   */
  readonly runs?: BootOptions["runs"];
  /**
   * Push recorded WideEvents to Console ingest (`oke dev` live Traces bridge).
   * See {@link BootOptions.runsBridge}.
   */
  readonly runsBridge?: BootOptions["runsBridge"];
  /**
   * Personal fields to archive (crypto-shred) from the validated input.
   * Keys are input property names; values become ciphertext under the
   * subject key.
   */
  readonly archiveInputFields?: readonly string[];
  /** Active environment for {@link OkeApp.boot} (`dev` / `test` / `prod`). */
  readonly env?: BootOptions["env"];
  /**
   * Compose mode (`oke dev` / `OKE_DOCKER=1`) — select the `dev` driver
   * profile at boot when `env` is omitted.
   */
  readonly docker?: BootOptions["docker"];
  /** Optional `oke.config.ts` document consumed at boot. */
  readonly config?: BootOptions["config"];
  /**
   * Compiled Manifest for flows with no hand-declared `effects` — highest
   * priority source for the boot-time capability stamp (see
   * {@link BootOptions.manifest}).
   */
  readonly manifest?: BootOptions["manifest"];
  /**
   * Project root for a lazy, best-effort effects extraction when a flow has
   * no hand-declared `effects` and no {@link manifest} was given (see
   * {@link BootOptions.rootDir}).
   */
  readonly rootDir?: BootOptions["rootDir"];
  /** Pre-built element runtimes (skip construction at boot when present). */
  readonly elements?: BootOptions["elements"];
  /** Vault create options (chain / allowDevFallbacks / secrets). */
  readonly vault?: BootOptions["vault"];
  /** Vault secret contracts (shorthand for `vault.secrets`). */
  readonly secrets?: BootOptions["secrets"];
  /**
   * Nested Gate bag — auth, policies, rate limits, HTTP posture.
   * Replaces root `auth` / `gates` / `unguardedHttp`.
   */
  readonly gate?: GateOptions;
  /** Signal declarations. */
  readonly signals?: BootOptions["signals"];
  /**
   * Signal element defaults. `concurrency` is how many `once` jobs this process
   * runs at once, each with a different ordering key (default 4; `1` runs them
   * one at a time).
   */
  readonly signal?: BootOptions["signal"];
  /** Named clock declarations. */
  readonly clocks?: BootOptions["clocks"];
  /**
   * Clock element defaults. `{ timezone: "Asia/Riyadh" }` applies to every
   * `clock()` / helper that omits `timezone` (explicit per-clock wins).
   * Prefer this over repeating `timezone` on each declaration.
   */
  readonly clock?: {
    readonly timezone?: string;
  };
  /** Store facet declarations to register. */
  readonly stores?: BootOptions["stores"];
  /**
   * Store-wide options. `{ search: { embed: { model, dims } } }` sets the project default for
   * field `.embed()` so columns can write bare `.embed()` and inherit;
   * per-field `{ model?, dims? }` still overrides.
   */
  readonly store?: {
    readonly search?: {
      readonly embed?: {
        readonly model: { readonly name: string } | string;
        readonly dims: number;
      };
    };
  };
  /**
   * Tier-1 read cache. Omitted caches pure store-read flows. `{ auto: false }`
   * turns that off. A flow can still opt in with `cache: true` or a duration,
   * and `cache: false` always disables. The key includes tenant, locale,
   * scopes, and membership roles.
   */
  readonly cache?: {
    readonly auto?: boolean;
    /** Auto-cache entry cap. Default 10_000. */
    readonly maxEntries?: number;
    /** Auto-cache TTL when a flow sets none. Default 60_000. */
    readonly defaultTtlMs?: number;
  };
  /** Channel runtime options. */
  readonly channel?: BootOptions["channel"];
  /** AI runtime options. */
  readonly ai?: BootOptions["ai"];
  /**
   * Boot automatically on first {@link OkeApp.execute} / {@link OkeApp.fetch}
   * call. Default `true` — gate posture, vault, capabilities, and the element
   * pipeline must run before any real traffic. Opt out only for intentional
   * pre-boot unit tests: `oke({ autoBoot: false })` skips `doBoot` entirely
   * (no gates / elements) and must never ship as a serving default.
   */
  readonly autoBoot?: boolean;
  /**
   * Start the background scheduler tick loop at boot.
   * Default: on when `env !== "test"`; off in test. Opt out with `false`.
   */
  readonly startScheduler?: boolean;
  /** Scheduler tick period ms (default 1000). Forwarded to boot. */
  readonly schedulerIntervalMs?: number;
  /** Durable-run lease duration ms (default 30_000). Forwarded to boot. */
  readonly journalLeaseMs?: number;
  /** Request body cap in bytes. Default 1 MiB. A route `maxBodySize` overrides it. */
  readonly maxRequestBodySize?: number;
  /**
   * Opt-in durable code version. Unset stamps nothing and checks nothing.
   * When set, new runs are stamped `app:<version>`. A stored stamp without
   * the `app:` prefix (0.23.1 and earlier) is treated as compatible and
   * restamped. An `app:` stamp that differs fails the run with OKE1076.
   */
  readonly codeVersion?: string;
}

/** Readiness probe state — see `GET /_/ready`. */
export type ReadyState = "booting" | "orphan_scan" | "ready";

/** Result of executing a flow. */
export interface ExecuteResult {
  readonly output: unknown;
  readonly failure: PipelineResult["failure"];
  readonly response: Response | undefined;
  readonly ctx: InvocationContext;
  /**
   * Derived projection of {@link InvocationContext.error} — never a separate
   * store. Always `=== ctx.error` by reference.
   */
  readonly error: unknown;
  readonly fx: Fx;
  /** Wide-event cache dimension from this invocation's telemetry. */
  readonly cache: "hit" | "miss" | "none";
  /** Handler duration in milliseconds (high-res; may be fractional). */
  readonly durationMs: number;
  /** WideEvent / run id for this invocation. */
  readonly runId: string;
}

/**
 * Unit-scoped attachment point — hooks and plugins cover this unit only.
 *
 * @typeParam D - Accumulated decoration types from unit `.plug()`
 */
export interface UnitHooks<D extends Record<string, unknown> = {}> {
  /**
   * Register a unit-level hook.
   *
   * @param stage - Pipeline stage
   * @param fn - Hook function
   */
  hook(stage: HookStage, fn: HookFn): UnitHooks<D>;
  /**
   * Attach a plugin to this unit only. Scope is the attachment point.
   *
   * @param pluginDef - Plugin from {@link plugin}
   */
  plug<P extends PluginDef>(pluginDef: P): UnitHooks<AccumulateDecorations<D, P>>;
}

/**
 * Module-augmentation slot filled by `src/flows/index.ts`.
 * Kernel tests do not import an app generated file, so this stays `{}`.
 */
export interface RegisteredFlowUnits {}

/**
 * `$routes` derived from {@link RegisteredFlowUnits} after `import "@/flows"`.
 *
 * @typeParam U - Augmented unit map
 */
export type RoutesFromRegisteredUnits<U = RegisteredFlowUnits> = {
  [K in keyof U]: U[K] extends Record<string, unknown> ? RoutesFromNamespace<U[K]> : never;
};

/**
 * Application instance — adopts flows, routes HTTP, runs the pipeline.
 *
 * @typeParam D - Accumulated decoration types from app `.plug()`
 * @typeParam R - Accumulated client route map from `.adopt({ unit })`
 */
export interface OkeApp<D extends Record<string, unknown> = {}, R extends AppRouteMap = {}> {
  /** App name. */
  readonly name: string;
  /** Whether AoT compilation is enabled. */
  readonly aot: boolean;
  /**
   * Accumulated flow contracts for `createClient<typeof app>`.
   * Type-level `in`/`out`/`errors` + runtime `method`/`path` for HTTP triggers.
   */
  readonly $routes: R;
  /** Active HTTP router (after build). */
  readonly router: Router<Binding>;
  /** Plugin registry (identity dedup, conflicts, capability capture). */
  readonly plugins: PluginRegistry;
  /** Whether {@link OkeApp.boot} has completed. */
  readonly booted: boolean;
  /**
   * Readiness for probes — `booting` until boot returns, `orphan_scan` while
   * the durable orphan resume runs, then `ready`. See `GET /_/ready`.
   */
  readonly readyState: ReadyState;
  /** Result of {@link OkeApp.boot} (element runtimes, capabilities). */
  readonly bootResult: BootResult | undefined;
  /**
   * Run the ordered boot sequence (vault → store → signal → clock → channel
   * → AI → runs → capabilities). Fails fast — a missing secret throws
   * before a single request can be served. Idempotent: a second call is a
   * no-op once booted. A failed start closes what it opened; call again once
   * the cause is fixed.
   *
   * @param overrides - Per-call overrides merged over the constructor options
   */
  boot(overrides?: Partial<BootOptions>): Promise<OkeApp<D, R>>;
  /**
   * Stop the background scheduler and close element runtimes.
   * Safe to call when not booted (no-op).
   */
  stop(): Promise<void>;
  /** Element runtimes after {@link OkeApp.boot} (`undefined` before boot). */
  readonly elements: ElementRuntimes | undefined;
  /** Per-flow capability tokens minted at boot from declared effects. */
  readonly capabilities: ReadonlyMap<string, CapabilityToken>;
  /**
   * Builtin auth binding after boot (session store + secret), when configured.
   */
  readonly authBinding: AppAuthBinding | undefined;
  /** Shared API key store when `gate.auth` is enabled. */
  readonly apiKeys: ApiKeyStore | undefined;
  /** Shared identity/credential store when `gate.auth` is enabled. */
  readonly identities: IdentityStore | undefined;
  /**
   * Attach a plugin app-wide. Scope is the attachment point.
   * Types accumulate — decorations are visible on downstream handlers.
   *
   * @param pluginDef - Plugin from {@link plugin}
   */
  plug<P extends PluginDef>(pluginDef: P): OkeApp<AccumulateDecorations<D, P>, R>;
  /**
   * Captured plugin capabilities for the Manifest.
   */
  pluginCapabilities(): Record<string, PluginCapabilities>;
  /**
   * Register an app-level hook (registration order).
   *
   * @param stage - Pipeline stage
   * @param fn - Hook function
   */
  hook(stage: HookStage, fn: HookFn): OkeApp<D, R>;
  /**
   * Unit-level attachment point (hooks + plugins).
   *
   * @param name - Unit name
   */
  unit(name: string): UnitHooks;
  /**
   * Look up a flow by name or handle.
   *
   * @param ref - Flow name or `{ name }` / FlowDef
   */
  flow(ref: NamedRef | AnyFlowDef): AnyFlowDef | undefined;
  /**
   * Adopt namespace objects and/or untriggered flows.
   *
   * - `.adopt({ notes })` — namespace key is the client unit; export names are
   *   methods. Accumulates contracts into {@link OkeApp.$routes}.
   * - `.adopt(stats)` — registers an untriggered flow for `fx.call` only.
   * - Variadic: `.adopt({ notes }, { bookings })`.
   *
   * Registration of HTTP bindings still happens in {@link on}; adopt makes
   * the composition root honest and carries types for the client.
   *
   * @param args - Namespace bags and/or individual flows
   */
  adopt<const Args extends readonly unknown[]>(
    ...args: Args
  ): OkeApp<D, R & RoutesFromAdoptArgs<Args>>;
  /**
   * Execute a flow through the hook pipeline (any trigger kind).
   *
   * @param flowDef - Flow to run
   * @param input - Input payload
   * @param trigger - Trigger for this invocation
   * @param extras - Request / params / parse flags
   */
  execute(
    flowDef: AnyFlowDef,
    input: unknown,
    trigger: Trigger,
    extras?: {
      readonly request?: Request;
      readonly params?: Record<string, string>;
      /** Skip execute-time schema validation (already done by the HTTP compiler). */
      readonly validated?: boolean;
      /** Pre-resolved auth principal (test harness / internal dispatch). */
      readonly auth?: ResolvedPrincipal | FxAuth;
      /** Pre-resolved operator principal. */
      readonly operator?: FxOperator;
      /** Pre-resolved principal (either plane). */
      readonly principal?: ResolvedPrincipal;
      /**
       * Console invoke-as / trusted in-process callers only.
       * When true, `principal` / `auth` injection applies outside `env: "test"`.
       * Must never be set from public HTTP request handling.
       */
      readonly trustedInvoke?: boolean;
      /**
       * Console Operator invoke — skip the flow's gate chain.
       * Takes effect only with {@link trustedInvoke}.
       */
      readonly bypassGates?: boolean;
      /**
       * Console Call API — open store handles with cleartext PII.
       * Takes effect only with {@link trustedInvoke}.
       */
      readonly revealPii?: boolean;
      /** Forced RLS bag (Console / Call API). Operator omit = no stamp. */
      readonly rls?: import("../../drivers/pg-rls.ts").RlsIdentity;
      /**
       * Console invoke-as: who looked as whom. Stamped on the run's dimensions
       * (`view_as_operator`, `view_as_user`, `view_as_gate`, `view_as_access`, `view_as_scope`).
       * Takes effect only with {@link trustedInvoke}.
       */
      readonly viewAs?: {
        readonly operator: string;
        readonly user: string | null;
        readonly gate: string | null;
        readonly access: "read" | "write";
        readonly scope: string;
      };
      /** Parent WideEvent id when this execution was caused by another. */
      readonly parentId?: string;
      /** Explicit run / WideEvent id (defaults to a new UUID). */
      readonly runId?: string;
      /** Tenant identity for cron / `fx.call` (propagated, unlike auth). */
      readonly tenant?: { readonly id: string | null };
      /** Explicit locale override for {@link Fx.t} / channel sends. */
      readonly locale?: string;
    },
  ): Promise<ExecuteResult>;
  /**
   * Dispatch an HTTP request through the router + pipeline. Also serves
   * `POST /_oke/:unit/:flow` (internal call bridge) and
   * `GET /_oke/client.json` (routes descriptor for the client).
   *
   * @param request - Web-standard Request
   */
  fetch(request: Request): Promise<Response>;
  /**
   * @internal Resume durable runs whose journaled wake time has elapsed
   * (test harness / clock-driven schedulers).
   *
   * @param now - Epoch-ms to evaluate against (defaults to the app clock)
   */
  resumeDurable(now?: number): Promise<void>;
  /**
   * Invoke all flows bound to a signal name.
   *
   * @param signal - Signal name or handle
   * @param payload - Payload
   * @param meta - Optional envelope from the bus (producer run id)
   */
  dispatchSignal(signal: NamedRef, payload?: unknown, meta?: SignalMeta): Promise<ExecuteResult[]>;
  /**
   * Invoke all flows bound to an `every` interval.
   *
   * @param interval - Interval string (e.g. `"1h"`)
   * @param extras - Optional tenant / parent for per-tenant clocks
   */
  dispatchEvery(
    interval: string,
    extras?: { readonly tenant?: { readonly id: string | null } },
  ): Promise<ExecuteResult[]>;
  /**
   * Invoke all flows bound to a CDC table change, as the change feed's jobs do.
   *
   * @param tableName - Table name
   * @param payload - `{ table, op, key }`; `table` is filled from `tableName`
   */
  dispatchCdc(
    tableName: string,
    payload: Omit<CdcPayload, "table"> & { readonly table?: string },
  ): Promise<ExecuteResult[]>;
  /**
   * Call a flow by name/handle (same path as `fx.call`).
   *
   * @param ref - Flow ref
   * @param input - Input
   */
  call(ref: NamedRef | AnyFlowDef, input?: unknown): Promise<unknown>;
  /**
   * Resolve a user-plane MCP tool exposure by its declared tool name.
   * Returns the bound flow when {@link on}`(`{@link mcp.tool}`(`"name"`).gate(...)`)
   * registered it; `undefined` when absent or ungated (not indexed).
   *
   * @param name - Tool name from `mcp.tool("…")`
   */
  resolveMcpTool(name: string): AnyFlowDef | undefined;
  /** All adopted bindings. */
  readonly bindings: readonly Binding[];
  /**
   * Look up the compiled parse/validate handler for an HTTP binding.
   *
   * @param binding - HTTP binding
   */
  compiledFor(binding: Binding): CompiledRoute | undefined;
  /**
   * Construction options — used by the test harness to re-bind channel /
   * secrets / gates without re-declaring them.
   */
  readonly $options: OkeOptions;
}

/** Caller-supplied context for one flow execution. */
export type ExecuteExtras = {
  readonly request?: Request;
  readonly params?: Record<string, string>;
  readonly validated?: boolean;
  readonly auth?: ResolvedPrincipal | FxAuth;
  readonly operator?: FxOperator;
  readonly principal?: ResolvedPrincipal;
  /** Console invoke-as / trusted in-process callers only. */
  readonly trustedInvoke?: boolean;
  /** Console Operator invoke — skip gates. Requires {@link trustedInvoke}. */
  readonly bypassGates?: boolean;
  /** Console Call API — cleartext store PII. Requires {@link trustedInvoke}. */
  readonly revealPii?: boolean;
  /** Forced RLS bag (Console / Call API). Operator omit = no stamp. */
  readonly rls?: import("../../drivers/pg-rls.ts").RlsIdentity;
  /** Console invoke-as: who looked as whom. Requires {@link trustedInvoke}. */
  readonly viewAs?: {
    readonly operator: string;
    readonly user: string | null;
    readonly gate: string | null;
    readonly access: "read" | "write";
    readonly scope: string;
  };
  /** Frozen origin identity for {@link Fx.principal} across `fx.call`. */
  readonly originPrincipal?: FxPrincipal;
  /** Explicit locale override for {@link Fx.t} / channel sends. */
  readonly locale?: string;
  /** Parent WideEvent id when this execution was caused by another. */
  readonly parentId?: string;
  /** Explicit run / WideEvent id (defaults to a new UUID). */
  readonly runId?: string;
  /** Tenant identity for cron / `fx.call` (propagated, unlike auth). */
  readonly tenant?: { readonly id: string | null };
  /** Worker / Clock registration — the job runs as `system:<handler>`. */
  readonly job?: JobIdentity;
  /** Surface of the caller, carried across `fx.call`. */
  readonly surface?: PrincipalSurface;
};
