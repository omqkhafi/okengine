/**
 * Ordered application boot — fail fast before a single request is served.
 *
 * ```
 * 1. Vault     — resolve every declared secret (list all gaps at once)
 * 2. Store     — bind drivers per environment; open connections
 * 3. Signals   — register declarations; open the bus
 * 4. Clocks    — reconcile into the Store
 * 4b. Journal  — bind the durable-run store (SKIP LOCKED + lease when shared)
 * 4c. Instances — fleet registry heartbeat (TTL liveness; off in test)
 * 5. Channel   — bind channel runtime
 * 6. AI        — bind AI runtime
 * 7. Runs      — open the runs store
 * 8. Caps      — mint per-flow capability tokens from the Manifest / effects
 * 9. Start     — consumers, clock wakes, scheduler (tick clocks + resume due
 *                durable runs + fleet heartbeat + runs prune)
 * ```
 *
 * A step that throws closes everything boot opened before it, and `close()` runs
 * the same list. Nothing claims a job until the last step.
 *
 * Element runtimes are loaded via `new URL("./boot-bind/"+name+".ts", …)` so
 * unused binders stay out of the `oke()` bundle (semantic tree-shaking).
 * Vault still loads whenever secrets are declared and lists every gap in one
 * failure; capability minting uses flow effect refs only — no element modules,
 * except a lazy `extractManifest` import import when a flow has no hand-declared
 * `effects` and neither {@link BootOptions.manifest} nor
 * {@link BootOptions.rootDir} / `OKE_ROOT_DIR` are set to derive one.
 *
 * The scheduler reads the effective state from the Store after reconciliation,
 * never the code directly (console §5).
 */

import type { TeamRoles } from "../auth/team-roles.ts";
import { resolveDriverId, type ConfigEnv, type OkeConfig } from "../config/index.ts";
import { CLOCK_DEFAULTS, JOURNAL_DEFAULTS } from "../config/driver-defaults.ts";
import type { AiRuntime, CreateAiRuntimeOptions } from "../elements/ai.ts";
import type { ChannelRuntime, CreateChannelRuntimeOptions } from "../elements/channel.ts";
import type { ClockDecl, ClockRuntime } from "../elements/clock.ts";
import type { GateDecl, GateRuntime } from "../elements/gate.ts";
import type { SignalDecl, SignalRuntime } from "../elements/signal.ts";
import type { StoreDecl, StoreRuntime } from "../elements/store.ts";
import { isOkModelSchema } from "../elements/store/okmodel-schema.ts";
import type {
  CreateVaultRuntimeOptions,
  VaultRuntime,
  VaultSecretDecl,
} from "../elements/vault.ts";
import type { JournalRuntime } from "./boot-bind/journal.ts";
import type { InstanceRuntime, InstanceStore } from "./instances.ts";
import { isBenignSqlDisconnect } from "./instances.ts";
import { resolveInstanceId } from "./instance-id.ts";
import {
  resolveRunsConsoleBridge,
  wrapRunsForConsoleIngest,
  type CreateRunsRuntimeOptions,
  type RunsConsoleBridgeTarget,
  type RunsRuntime,
} from "../runs/index.ts";
import { createCapabilityToken, type CapabilityToken } from "./capability.ts";
import { throwOke } from "./errors.ts";
import type { AnyFlowDef } from "./flow.ts";
import type { Binding } from "./on.ts";
import type { Manifest } from "../manifest/types.ts";
import { emitBootWarn } from "../runtime/boot-warn.ts";

/** Pre-built or partially-built element runtimes. */
export interface ElementRuntimes {
  readonly vault?: VaultRuntime;
  readonly store?: StoreRuntime;
  readonly signal?: SignalRuntime;
  readonly clock?: ClockRuntime;
  readonly gate?: GateRuntime;
  readonly channel?: ChannelRuntime;
  readonly ai?: AiRuntime;
  readonly runs?: RunsRuntime;
  /** Pre-bound durable-run journal (skips driver resolution). */
  readonly journal?: JournalRuntime;
  /** Pre-bound fleet registry (skips driver resolution). */
  readonly instances?: InstanceRuntime;
}

/** Declarations + options consumed by {@link bootApplication}. */
export interface BootOptions {
  /**
   * Active {@link ConfigEnv} (`dev` · `test` · `prod`).
   * Default: `prod` when `NODE_ENV=production`; `dev` when Compose is up
   * ({@link docker} / `OKE_DOCKER=1`); otherwise `test`.
   */
  readonly env?: ConfigEnv;
  /**
   * Compose infra is up (`oke dev` / `OKE_DOCKER=1`): prefer compose URLs
   * (`.env.local`) and resolve {@link env} to `dev` when unset.
   * When unset, derived from `process.env.OKE_DOCKER`.
   */
  readonly docker?: boolean;
  /** Optional `oke.config.ts` document. */
  readonly config?: OkeConfig;
  /** Pre-built runtimes (skip construction when present). */
  readonly elements?: ElementRuntimes;
  /** Vault secret contracts. */
  readonly secrets?: readonly VaultSecretDecl[];
  /** Vault create options (chain / allowDevFallbacks). */
  readonly vault?: Omit<CreateVaultRuntimeOptions, "secrets"> & {
    readonly secrets?: readonly VaultSecretDecl[];
  };
  /** Gate declarations for the runtime. */
  readonly gates?: readonly GateDecl[];
  /**
   * HTTP auth-posture enforcement at boot.
   * - `"deny"` (default) — every HTTP trigger must carry a gate or `.public()`
   * - `"allow"` — skips the audit **only** when {@link env} is `"test"`;
   *   ignored in local/prod/docker (never a production-wide bypass).
   *   Migrate real apps with per-trigger `.public()`.
   */
  readonly unguardedHttp?: "deny" | "allow";
  /**
   * What declared scopes may name: resources, fields, actions, operator scopes.
   * Default: derived from {@link manifest}; with neither, boot checks grammar and plane only.
   */
  readonly scopes?: import("../auth/scopes.ts").ScopeCatalog;
  /** Signal declarations. */
  readonly signals?: readonly SignalDecl[];
  /**
   * Signal element defaults. `concurrency` is how many `once` jobs one process
   * runs at once, each with a different ordering key (default 4).
   * `shutdownTimeoutMs` is how long shutdown waits for running handlers before
   * it aborts them and leaves their messages to run again (default 25 000).
   * `idempotencyTtlMs` is how long the `redis` driver skips a second emit with
   * the same `idempotencyKey` (default 24 h).
   */
  readonly signal?: {
    readonly concurrency?: number;
    readonly shutdownTimeoutMs?: number;
    readonly idempotencyTtlMs?: number;
  };
  /** Named clock declarations. */
  readonly clocks?: readonly ClockDecl[];
  /**
   * Clock element defaults — `{ timezone }` for declarations that omit
   * `timezone`. Merged with `defineConfig({ clock: { timezone } })` at bind
   * (`oke({ clock })` wins over config).
   */
  readonly clock?: {
    readonly timezone?: string;
  };
  /** Store facet declarations to register. */
  readonly stores?: readonly StoreDecl[];
  /** Channel runtime options. */
  readonly channel?: CreateChannelRuntimeOptions;
  /** AI runtime options. */
  readonly ai?: CreateAiRuntimeOptions;
  /** Runs runtime or create options. */
  readonly runs?: RunsRuntime | CreateRunsRuntimeOptions;
  /**
   * Push recorded WideEvents to Console ingest (`oke dev` live Traces bridge).
   * When set (or via `OKE_RUNS_INGEST_*` env), boot enables a runs store
   * automatically (`files` in `dev`/`prod`, `memory` in `test`). `false`
   * disables env lookup. Prod recording stays opt-in — only `oke dev`
   * sets the env.
   */
  readonly runsBridge?: RunsConsoleBridgeTarget | false;
  /** Adopted bindings (for every→cron + signal consumers). */
  readonly bindings?: readonly Binding[];
  /** Flows known to the app (for capability minting). */
  readonly flows?: readonly AnyFlowDef[];
  /**
   * Compiled Manifest to derive capability tokens from for flows with no
   * hand-declared `effects` (highest priority — build tooling / bundler
   * import, never a filesystem read the kernel performs itself).
   */
  readonly manifest?: Manifest;
  /**
   * Project root for a lazy, best-effort `extractManifest` when a flow has
   * no hand-declared `effects` and no {@link manifest} was given. Explicit
   * opt-in only — never defaults to `process.cwd()` — so the existing test
   * suite (hundreds of boots against synthetic flows, not a real source
   * tree) never pays extraction cost. Falls back to `OKE_ROOT_DIR` when
   * unset (the CLI sets this for `oke dev` / `oke start`).
   */
  readonly rootDir?: string;
  /**
   * Dispatch a cron / every interval when the scheduler fires.
   *
   * @param name - Cron name or every-interval
   */
  readonly onCronFire?: (name: string) => void | Promise<void>;
  /** Tenant ids for per-tenant clock expansion at reconcile. */
  readonly tenantIds?: () => readonly string[] | Promise<readonly string[]>;
  /** Bind `gate.auth.tenant`'s store once the `store` element is up. */
  readonly bindTenants?: (store: StoreRuntime | undefined) => Promise<void>;
  /** Roles of `gate.auth.tenant.roles`, checked with the declared scopes. */
  readonly tenantRoles?: TeamRoles;
  /**
   * Dispatch a signal message to bound flows.
   *
   * @param signal - Signal name
   * @param payload - Payload
   * @param meta - Optional envelope (producer run id for trace chains)
   */
  readonly onSignal?: (
    signal: string,
    payload: unknown,
    meta?: import("../drivers/signal-types.ts").SignalMeta,
  ) => void | Promise<void>;
  /**
   * Resume due durable runs — called on every scheduler tick when any flow
   * declares `durable: true` (claimDueSleep on the shared journal store).
   */
  readonly onDurableResume?: () => void | Promise<void>;
  /** Durable-run lease duration ms (default 30_000 — matches Signal claims). */
  readonly journalLeaseMs?: number;
  /** Opt-in durable code version. Unset skips the stamp and the check. */
  readonly codeVersion?: string;
  /** Tier-1 cache bounds. Defaults: 10_000 entries, 60s TTL. */
  readonly cache?: {
    readonly maxEntries?: number;
    readonly defaultTtlMs?: number;
  };
  /** Injectable clock for test / frozen harnesses. */
  readonly now?: () => number;
  /**
   * Test-only client injection for binders that open redis / signal redis.
   * Production apps leave this unset.
   */
  readonly clients?: {
    readonly kv?: import("../drivers/types.ts").KvClientLike;
    readonly signalRedis?: import("../drivers/signal-types.ts").SignalRedisClientLike;
  };
  /**
   * Process instance id for Clock / Journal / fleet registry.
   * When unset, boot mints one `inst-<okid>` and passes it to every binder.
   */
  readonly instanceId?: string;
  /** Injected fleet store (chaos / tests — activates the registry in `test`). */
  readonly instanceStore?: InstanceStore;
  /** Fleet heartbeat write interval ms (default 5_000). */
  readonly instanceHeartbeatMs?: number;
  /** Fleet presence TTL ms (default 30_000 — matches Clock / Journal). */
  readonly instanceLeaseMs?: number;
  /**
   * Start a background scheduler tick loop.
   * Default: `true` when `env !== "test"`; `false` in test (opt in explicitly).
   * Opt out in production with `startScheduler: false`.
   */
  readonly startScheduler?: boolean;
  /** Scheduler tick period ms (default 1000). */
  readonly schedulerIntervalMs?: number;
}

/** Result of a successful boot. */
export interface BootResult {
  readonly vault?: VaultRuntime;
  readonly store?: StoreRuntime;
  readonly signal?: SignalRuntime;
  readonly clock?: ClockRuntime;
  readonly gate?: GateRuntime;
  readonly channel?: ChannelRuntime;
  readonly ai?: AiRuntime;
  readonly runs?: RunsRuntime;
  /** Durable-run journal (present when any flow declares `durable: true`). */
  readonly journal?: JournalRuntime;
  /**
   * Unified process instance id (Clock, Journal, and the fleet registry
   * share this value).
   */
  readonly instanceId: string;
  /** Fleet registry (absent in `test` unless a store is injected). */
  readonly instances?: InstanceRuntime;
  /** Per-flow capability tokens minted from declared effects. */
  readonly capabilities: ReadonlyMap<string, CapabilityToken>;
  /** Stop the background scheduler (if started). */
  stopScheduler(): void;
  /** Close element runtimes. */
  close(): Promise<void>;
}

/** Which element runtimes a boot must construct / import. */
export interface ElementNeeds {
  readonly vault: boolean;
  readonly store: boolean;
  readonly signal: boolean;
  readonly clock: boolean;
  readonly gate: boolean;
  readonly channel: boolean;
  readonly ai: boolean;
  readonly runs: boolean;
  /** Durable-run journal — any flow with `durable: true`. */
  readonly journal: boolean;
}

/**
 * Decide which element runtimes are required from BootOptions alone —
 * declaration arrays, pre-built runtimes, flow effects, and bindings.
 * Does not import any element runtime module.
 *
 * @param options - Boot declarations
 */
export function resolveElementNeeds(options: BootOptions): ElementNeeds {
  const pre = options.elements ?? {};
  let vault =
    pre.vault !== undefined ||
    (options.vault?.secrets ?? options.secrets ?? []).length > 0 ||
    (options.vault?.requiredEnv?.length ?? 0) > 0;
  let store = pre.store !== undefined || (options.stores?.length ?? 0) > 0;
  let signal = pre.signal !== undefined || (options.signals?.length ?? 0) > 0;
  let clock = pre.clock !== undefined || (options.clocks?.length ?? 0) > 0;
  let gate = pre.gate !== undefined || (options.gates?.length ?? 0) > 0;
  let channel = pre.channel !== undefined || options.channel !== undefined;
  let ai = pre.ai !== undefined || options.ai !== undefined;
  let runs =
    pre.runs !== undefined ||
    options.runs !== undefined ||
    resolveRunsConsoleBridge(options.runsBridge) !== null;
  let journal = pre.journal !== undefined;

  const considerFlow = (f: AnyFlowDef): void => {
    const e = f.effects;
    if (f.durable === true) journal = true;
    const touchesStore = [...(e?.reads ?? []), ...(e?.writes ?? [])].some(
      (ref) =>
        ref.startsWith("sql:") ||
        ref.startsWith("kv:") ||
        ref.startsWith("files:") ||
        ref.startsWith("index:"),
    );
    if (touchesStore) store = true;
    if ((e?.emits?.length ?? 0) > 0) signal = true;
    if ((e?.secrets?.length ?? 0) > 0) vault = true;
    if ((e?.sends?.length ?? 0) > 0) channel = true;
    if ((e?.asks?.length ?? 0) > 0) ai = true;
    for (const t of f.triggers) {
      if (t.kind === "clock" || t.kind === "every") clock = true;
      if (t.kind === "signal") signal = true;
      if (t.kind === "cdc") {
        store = true;
        signal = true;
      }
      if (t.kind === "http" && t.gates.length > 0) gate = true;
    }
  };

  for (const f of options.flows ?? []) considerFlow(f);
  for (const b of options.bindings ?? []) {
    considerFlow(b.flow);
    const t = b.trigger;
    if (t.kind === "clock" || t.kind === "every") clock = true;
    if (t.kind === "signal") signal = true;
    if (t.kind === "cdc") {
      store = true;
      signal = true;
    }
    if (t.kind === "http" && t.gates.length > 0) gate = true;
  }

  // AI agents share the gate runtime for tool checks.
  if (ai) gate = true;
  if (options.onSignal && (options.bindings ?? []).some((b) => b.trigger.kind === "signal")) {
    signal = true;
  }

  return { vault, store, signal, clock, gate, channel, ai, runs, journal };
}

/**
 * Whether boot should open the fleet registry.
 *
 * `test` stays off unless a store is injected. `dev`/`prod` activate when
 * a shared SQL URL exists and Clock or Journal is actually postgres — or
 * when the app has neither (HTTP-only replicas still census on Postgres).
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param needs - Resolved element needs
 */
function shouldBindFleetRegistry(
  options: BootOptions,
  env: ConfigEnv,
  needs: ElementNeeds,
): boolean {
  if (options.elements?.instances !== undefined) return true;
  if (options.instanceStore !== undefined) return true;
  if (env === "test") return false;
  const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL;
  if (!url) return false;
  const clockDriver = resolveDriverId(options.config?.drivers?.clock, env, CLOCK_DEFAULTS);
  const journalDriver = resolveDriverId(options.config?.drivers?.journal, env, JOURNAL_DEFAULTS);
  if (needs.clock && clockDriver === "postgres") return true;
  if (needs.journal && journalDriver === "postgres") return true;
  return !needs.clock && !needs.journal;
}

/**
 * Dynamically load a boot-bind module without pulling it into the bundler
 * graph (expression `new URL` — Bun resolves at runtime).
 *
 * @param name - Binder file stem (`store`, `vault`, …)
 */
async function loadBind<T>(name: string): Promise<T> {
  const url = new URL(`./boot-bind/${name}.ts`, import.meta.url);
  return import(url.href) as Promise<T>;
}

/** What a binder tells boot: how to close what it opened, and what starts last. */
export interface BootHooks {
  /**
   * Register how to close something, the moment it is opened. A failed start and
   * `close()` run the same list, newest first.
   *
   * @param close - `failed` is true when a failed start is being undone
   */
  opened(close: (failed: boolean) => unknown): void;
  /**
   * Work that begins to run jobs. Boot starts it once everything is bound.
   *
   * @param start - Starts consumers or timers
   */
  ready(start: () => unknown): void;
}

/** What one boot has opened so far, and what it has left to start. */
function createBootScope() {
  const closers: Array<{
    readonly close: (failed: boolean) => unknown;
    /** A runtime passed in `elements`: `close()` closes it, a failed start does not. */
    readonly callers: boolean;
  }> = [];
  const stoppers: Array<(failed: boolean) => unknown> = [];
  const starts: Array<() => unknown> = [];
  return {
    hooks: {
      opened: (close) => void closers.push({ close, callers: false }),
      ready: (start) => void starts.push(start),
    } satisfies BootHooks,
    /** Register how `close()` closes a runtime the caller passed in. */
    callers: (close: () => unknown): void => void closers.push({ close, callers: true }),
    /** Register what closes after everything else: what the others write through. */
    last: (close: () => unknown, callers: boolean): void =>
      void closers.unshift({ close, callers }),
    /** Register what runs before anything closes: stop new work, wait for running work. */
    first: (stop: (failed: boolean) => unknown): void => void stoppers.push(stop),
    async start(): Promise<void> {
      for (const step of starts) await step();
    },
    /** Every step runs, whatever an earlier one threw. */
    async close(failed: boolean): Promise<void> {
      const errors: unknown[] = [];
      const steps = [
        ...stoppers,
        ...closers.toReversed().flatMap((c) => (failed && c.callers ? [] : [c.close])),
      ];
      for (const step of steps) {
        try {
          await step(failed);
        } catch (err) {
          errors.push(err);
        }
      }
      // `close()` rejects with the first error; after a failed start the boot error wins.
      for (const err of failed ? errors : errors.slice(1)) {
        console.error("oke boot: a resource failed to close", err);
      }
      if (!failed && errors.length > 0) throw errors[0];
    },
  };
}

/**
 * Run the ordered boot sequence. Fails fast — a missing secret throws
 * before store/signal/… open, so no request can be served.
 *
 * A failed start closes what boot opened and rethrows the error unchanged.
 * Runtimes passed in {@link BootOptions.elements} stay the caller's.
 *
 * @param options - Declarations, config, pre-built runtimes
 * @param deferStart - Takes over starting consumers, wakes and the scheduler,
 *   for a caller that still has steps to run; default: boot starts them last.
 *   If one of those steps throws, the caller runs `undo` instead of `close()`:
 *   it closes what a failed start closes
 */
export async function bootApplication(
  input: BootOptions = {},
  deferStart?: (start: () => Promise<void>, undo: () => Promise<void>) => void,
): Promise<BootResult> {
  const scope = createBootScope();
  try {
    const result = await openApplication(input, scope);
    if (deferStart) deferStart(scope.start, () => scope.close(true));
    else await scope.start();
    return result;
  } catch (err) {
    await scope.close(true);
    throw err;
  }
}

async function openApplication(
  input: BootOptions,
  scope: ReturnType<typeof createBootScope>,
): Promise<BootResult> {
  const { hooks, callers } = scope;
  const docker =
    input.docker === true || (input.docker !== false && process.env.OKE_DOCKER === "1");
  // Three targets: `prod` when NODE_ENV=production; `dev` when compose infra
  // is up (`oke dev` / `OKE_DOCKER=1`); otherwise `test` (PGLite / memory).
  const env: ConfigEnv =
    input.env ?? (process.env.NODE_ENV === "production" ? "prod" : docker ? "dev" : "test");
  let config = input.config;
  if (config === undefined) {
    try {
      const { loadOkeConfig } = await import("../cli/load-config.ts");
      config = (await loadOkeConfig(process.cwd())).config;
    } catch {
      config = undefined;
    }
  }
  const instanceId = resolveInstanceId(input.instanceId);
  const options: BootOptions = { ...input, config, env, docker, instanceId };
  const pre = options.elements ?? {};
  const now = options.now ?? (() => Date.now());
  const needs = resolveElementNeeds(options);

  // 0. Scopes — a declared scope that is not valid fails before anything opens.
  const scopeSite =
    options.gates?.length ||
    options.signals?.length ||
    options.clocks?.length ||
    options.stores?.some((s) => s.facet === "sql" && isOkModelSchema(s.schema)) ||
    options.tenantRoles?.names.length;
  if (scopeSite || options.manifest) {
    const href = new URL("../auth/scopes-boot.ts", import.meta.url).href;
    ((await import(href)) as typeof import("../auth/scopes-boot.ts")).assertBootScopes(options);
  }

  // 1. Vault — module loads only when secrets (or a pre-built vault) exist.
  let vault = pre.vault;
  if (needs.vault) {
    if (!vault) {
      const { bindVault } = await loadBind<typeof import("./boot-bind/vault.ts")>("vault");
      vault = await bindVault(options, env, hooks);
    } else {
      const theirs = vault;
      callers(() => theirs.close());
      if (!theirs.booted) await theirs.boot();
    }
  }

  // Parallel-load remaining binders after Vault fail-fast.
  const binderLoads: Promise<unknown>[] = [];
  type StoreBind = typeof import("./boot-bind/store.ts");
  type SignalBind = typeof import("./boot-bind/signal.ts");
  type ClockBind = typeof import("./boot-bind/clock.ts");
  type JournalBind = typeof import("./boot-bind/journal.ts");
  type GateBind = typeof import("./boot-bind/gate.ts");
  type ChannelBind = typeof import("./boot-bind/channel.ts");
  type AiBind = typeof import("./boot-bind/ai.ts");
  type RunsBind = typeof import("./boot-bind/runs.ts");
  type InstancesBind = typeof import("./boot-bind/instances.ts");

  let storeBind: StoreBind | undefined;
  let signalBind: SignalBind | undefined;
  let clockBind: ClockBind | undefined;
  let journalBind: JournalBind | undefined;
  let gateBind: GateBind | undefined;
  let channelBind: ChannelBind | undefined;
  let aiBind: AiBind | undefined;
  let runsBind: RunsBind | undefined;
  let instancesBind: InstancesBind | undefined;

  if (needs.store && !pre.store) {
    binderLoads.push(
      loadBind<StoreBind>("store").then((m) => {
        storeBind = m;
      }),
    );
  }
  if (needs.signal && !pre.signal) {
    binderLoads.push(
      loadBind<SignalBind>("signal").then((m) => {
        signalBind = m;
      }),
    );
  }
  if (needs.clock) {
    binderLoads.push(
      loadBind<ClockBind>("clock").then((m) => {
        clockBind = m;
      }),
    );
  }
  if (needs.journal && !pre.journal) {
    binderLoads.push(
      loadBind<JournalBind>("journal").then((m) => {
        journalBind = m;
      }),
    );
  }
  const wantInstances = shouldBindFleetRegistry(options, env, needs);
  if (wantInstances && !pre.instances) {
    binderLoads.push(
      loadBind<InstancesBind>("instances").then((m) => {
        instancesBind = m;
      }),
    );
  }
  if (needs.gate && !pre.gate) {
    binderLoads.push(
      loadBind<GateBind>("gate").then((m) => {
        gateBind = m;
      }),
    );
  }
  if (needs.channel && !pre.channel) {
    binderLoads.push(
      loadBind<ChannelBind>("channel").then((m) => {
        channelBind = m;
      }),
    );
  }
  if (needs.ai && !pre.ai) {
    binderLoads.push(
      loadBind<AiBind>("ai").then((m) => {
        aiBind = m;
      }),
    );
  }
  if (needs.runs && !pre.runs && !(options.runs && isRunsRuntime(options.runs))) {
    binderLoads.push(
      loadBind<RunsBind>("runs").then((m) => {
        runsBind = m;
      }),
    );
  }
  await Promise.all(binderLoads);

  // 2. Store
  let store = pre.store;
  if (needs.store) {
    if (!store) {
      store = storeBind!.bindStore(options, env, now, docker);
    } else {
      for (const decl of options.stores ?? []) {
        store.register?.(decl);
      }
    }
  }

  // Closes after everything that reads or writes through it.
  if (store) {
    const bound = store;
    scope.last(() => bound.stopModels?.(), pre.store !== undefined);
  }

  // 2b. OKModel clients — a database that is behind (OKM1520) stops the start here.
  await store?.startModels?.();
  if (!pre.store) await storeBind?.assertKvTables(options, env, docker, store);

  // 2c. OKModel schemas against the Manifest — warnings only, lazy slot.
  const modelStores = (options.stores ?? []).filter(
    (decl) => decl.facet === "sql" && isOkModelSchema(decl.schema),
  );
  if (options.manifest !== undefined && modelStores.length > 0) {
    const { checkSchemaFacts } =
      await loadBind<typeof import("./boot-bind/schema-facts.ts")>("schema-facts");
    await checkSchemaFacts({
      stores: options.stores ?? [],
      manifest: options.manifest,
      config,
      env,
      vault: needs.vault,
    });
  }

  // What runs jobs, and how it stops: registered before any of it exists.
  let signal = pre.signal;
  let clock = pre.clock;
  let wakesStarted = false;
  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  const inflight = new Map<string, Promise<void>>();
  let stopping = false;
  /**
   * Stop the scheduler interval and wake timers.
   * Does not wait for a tick that has already started — {@link BootResult.close} does.
   */
  const stopScheduler = (): void => {
    stopping = true;
    if (schedulerTimer !== undefined) {
      clearInterval(schedulerTimer);
      schedulerTimer = undefined;
    }
    // A caller's clock keeps the wakes it had when boot never started any.
    if (!pre.clock || wakesStarted) clock?.stopWakes();
  };
  scope.first(stopScheduler);
  // Claims stop first, so the scheduler's drain ends with the running jobs.
  scope.first((failed) => (failed && pre.signal ? undefined : signal?.bus?.quiesce?.()));
  scope.first(() => Promise.all(inflight.values()));

  // 3. Signals
  if (needs.signal) {
    if (!signal) {
      signal = await signalBind!.bindSignal(options, env, now, docker, store, hooks);
      const bound = signal;
      hooks.opened(() => bound.close());
    } else {
      const theirs = signal;
      callers(() => theirs.close());
      // Pre-built: still register decls / start if needed.
      for (const decl of options.signals ?? []) {
        signal.register(decl);
      }
      if (!signal.bus) {
        await signal.start();
      }
    }
  }

  // Tenant ids come from the database: the SQL store binds before the Clock reads them.
  await options.bindTenants?.(store);

  // 4. Clocks
  if (needs.clock) {
    // Its wakes run jobs, so they are part of the start.
    const bound = await clockBind!.bindClock(options, env, now, clock, store, {
      opened: hooks.opened,
      ready: (startWakes) =>
        hooks.ready(() => {
          wakesStarted = true;
          return startWakes();
        }),
    });
    clock = bound.clock;
  }

  // 4b. Journal — durable-run store (shared + leased when a driver is bound).
  let journal = pre.journal;
  const closeJournal = (bound: JournalRuntime) => (): unknown =>
    (bound.store as { close?: () => Promise<void> }).close?.();
  if (journal) callers(closeJournal(journal));
  if (needs.journal && !journal) {
    journal = (await journalBind!.bindJournal(options, env, store)).journal;
    hooks.opened(closeJournal(journal));
  }

  // 4c. Fleet registry — one row per process (TTL liveness). Off in `test`
  // unless a store is injected. Shares the 1s scheduler timer; writes every 5s.
  let instances = pre.instances;
  if (instances) {
    const theirs = instances;
    callers(() => theirs.close());
  } else if (instancesBind) {
    instances = (await instancesBind.bindInstances(options, env, instanceId, now, store, hooks))
      ?.instances;
  }

  let refreshChannel: (() => Promise<void>) | undefined;
  let pruneRuns: (() => Promise<number>) | undefined;

  // Gate (before AI)
  let gate = pre.gate;
  if (needs.gate && !gate) {
    gate = await gateBind!.bindGate(options, now, env, docker, store);
  }

  // 5. Channel
  let channel = pre.channel;
  if (needs.channel && !channel) {
    channel = await channelBind!.bindChannel(options, env, now, docker, store);
    refreshChannel = channel.refresh?.bind(channel);
  }

  // 6. AI
  let ai = pre.ai;
  if (needs.ai && !ai) {
    ai = aiBind!.bindAi(options, gate, now, env, docker, vault, journal?.store);
  }

  // 7. Runs
  let runs = pre.runs;
  const runsBridge = resolveRunsConsoleBridge(options.runsBridge);
  if (needs.runs || runsBridge) {
    const theirs = runs !== undefined || (!!options.runs && isRunsRuntime(options.runs));
    if (!runs) {
      if (options.runs && isRunsRuntime(options.runs)) {
        runs = options.runs;
        if (!runs.store) await runs.open();
      } else {
        const runsOpts = options.runs && !isRunsRuntime(options.runs) ? options.runs : undefined;
        if (!runsBind) {
          const m = await loadBind<RunsBind>("runs");
          runsBind = m;
        }
        runs = await runsBind!.bindRuns(options, env, runsOpts, store);
      }
    } else if (!runs.store) {
      await runs.open();
    }
    pruneRuns = runs?.prune?.bind(runs);
    if (runs && runsBridge) {
      runs = wrapRunsForConsoleIngest(runs, runsBridge);
    }
    if (runs) {
      const bound = runs;
      if (theirs) callers(() => bound.flush());
      else {
        hooks.opened(async (failed) => {
          await bound.flush();
          if (failed) await bound.close();
        });
      }
    }
  }

  // 8. Caps — effect refs only; no element modules (unless a lazy extract is needed).
  const capabilities = await mintCapabilities(options.flows ?? [], env, {
    manifest: options.manifest,
    rootDir: options.rootDir,
    docker,
  });

  const needsIdempotencyJournal = (options.flows ?? []).some((f) => {
    const mode = f.resolvedIdempotency?.mode;
    return mode === "auto" || mode === "required";
  });
  // Read before an idempotency-only journal binds: that one alone starts no scheduler.
  const durableJournal = journal !== undefined;
  if (!journal && needsIdempotencyJournal) {
    journalBind ??= await loadBind<JournalBind>("journal");
    journal = (await journalBind.bindJournal(options, env, store)).journal;
    hooks.opened(closeJournal(journal));
  }

  // 9. `.adopt()` barrel freshness — opt-in only (same `rootDir` gate as
  // capability minting above; never a filesystem read the kernel performs
  // on its own).
  await assertAdoptBarrelFresh(options.flows ?? [], env, options.rootDir, docker);

  // 9. Scheduler — one timer drives clock ticks, durable-run resume, heartbeat.
  const startScheduler = options.startScheduler ?? env !== "test";
  const signalBus = signal?.bus ?? undefined;
  const wantsScheduler =
    startScheduler &&
    (clock !== undefined ||
      durableJournal ||
      instances !== undefined ||
      signalBus !== undefined ||
      needs.channel ||
      needs.runs);
  hooks.ready(() => {
    if (!wantsScheduler || stopping) return;
    const period = options.schedulerIntervalMs ?? 1000;
    const clockRt = clock;
    const durableResume = options.onDurableResume;
    const fleet = instances;
    /** Swallow pause / disconnect noise so compose-stop does not flood the TTY. */
    const ignoreBenignSql = (err: unknown): void => {
      if (isBenignSqlDisconnect(err)) return;
      // Unexpected scheduler failures stay visible.
      console.error(err);
    };
    const spawn = (name: string, task: () => Promise<unknown>): void => {
      if (stopping || inflight.has(name)) return;
      const run = Promise.resolve()
        .then(task)
        .then(() => undefined)
        .catch(ignoreBenignSql)
        .finally(() => {
          inflight.delete(name);
        });
      inflight.set(name, run);
    };
    schedulerTimer = setInterval(() => {
      if (signalBus) spawn("signal", () => signalBus.drain());
      if (refreshChannel) spawn("channel", () => refreshChannel!());
      if (clockRt) spawn("clock", () => Promise.resolve(clockRt.tick()));
      if (journal && durableResume) spawn("durable", () => Promise.resolve(durableResume()));
      if (fleet) spawn("fleet", () => fleet.maybeHeartbeat());
      if (pruneRuns) spawn("runs", () => pruneRuns!());
      const stem = ["run", "events"].join("-");
      spawn("agents", () =>
        import(`../elements/ai/${stem}.ts`).then(
          (mod: typeof import("../elements/ai/run-events.ts")) => mod.sweepInstalledAgentEvents(),
        ),
      );
    }, period);
    schedulerTimer.unref?.();
  });

  return {
    vault,
    store,
    signal,
    clock,
    gate,
    channel,
    ai,
    runs,
    journal,
    instanceId,
    instances,
    capabilities,
    stopScheduler,
    close: () => scope.close(false),
  };
}

/** Per-process guard so the "no effects" boot warning fires once, not per-flow. */
let noEffectsWarned = false;

/** Reset the once-per-process "no effects" warn latch (tests only). */
export function resetNoEffectsWarnForTests(): void {
  noEffectsWarned = false;
}

/** Result of a best-effort Manifest extract (never throws). */
type AutoExtractResult = {
  readonly manifest?: Manifest;
  /** Present when extract threw — surfaced before OKE1020 in strict boots. */
  readonly error?: string;
};

/**
 * Best-effort AoT extraction from `rootDir` — mirrors the CLI's own lazy,
 * defensive `extractManifest` use (`oke dev`'s `tryLoadProjectManifest`).
 * Never throws: a broken or mid-edit source tree just means "no Manifest
 * available," handled by the caller like any other missing Manifest.
 *
 * `new URL` (not a literal specifier) so `oxc-parser` / the whole compiler
 * never enters the bundler graph for apps that never hit this path — same
 * trick as {@link loadBind} for the element binders.
 *
 * @param rootDir - Project root to extract from
 */
async function tryAutoExtractManifest(rootDir: string): Promise<AutoExtractResult> {
  try {
    const href = new URL("../compiler/extract.ts", import.meta.url.replace(/\\/g, "/")).href;
    const { extractManifest } = (await import(href)) as typeof import("../compiler/extract.ts");
    return { manifest: await extractManifest({ rootDir }) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { error: message.length > 0 ? message : "unknown extract failure" };
  }
}

/**
 * Mint capability tokens from each flow's declared effects, falling back to
 * a Manifest-derived stamp when a flow declares no `effects` of its own —
 * an explicit {@link BootOptions.manifest}, or a lazy AoT extract from
 * {@link BootOptions.rootDir} / `OKE_ROOT_DIR`.
 *
 * When a Manifest is available but a Flow is absent from it (framework /
 * plugin Flows outside the app tree), stamp an empty least-privilege token
 * automatically — do not hand-declare `effects: {}` on those Flows.
 *
 * When neither Manifest nor declared effects are available: `test` stays
 * open with a once-per-process `oke boot:` warning; `dev` with compose
 * infra and `prod` fail loud (`OKE1020`) — never a silent open door in a
 * deploy-shaped environment.
 *
 * @param flows - Adopted flows
 * @param env - Resolved {@link ConfigEnv}
 * @param options - Manifest / rootDir sources for the fallback stamp
 */
export async function mintCapabilities(
  flows: readonly AnyFlowDef[],
  env: ConfigEnv = "test",
  options: {
    readonly manifest?: Manifest;
    readonly rootDir?: string;
    readonly docker?: boolean;
  } = {},
): Promise<Map<string, CapabilityToken>> {
  const map = new Map<string, CapabilityToken>();

  let manifest = options.manifest;
  let extractError: string | undefined;
  const needsManifest =
    manifest === undefined &&
    flows.some(
      (f) =>
        f.effects === undefined || (f.idempotency !== false && f.resolvedIdempotency === undefined),
    );
  if (needsManifest) {
    const rootDir = options.rootDir ?? process.env["OKE_ROOT_DIR"];
    if (rootDir) {
      const extracted = await tryAutoExtractManifest(rootDir);
      manifest = extracted.manifest;
      extractError = extracted.error;
    }
  }

  for (const f of flows) {
    const manifestFlow = manifest?.flows?.[f.name];
    if (manifestFlow?.idempotency) f.resolvedIdempotency = manifestFlow.idempotency;
    if (manifestFlow?.usesRaw === true) f.usesRaw = true;

    if (f.effects !== undefined) {
      map.set(f.name, createCapabilityToken(f.name, f.effects));
      continue;
    }

    const stamped = manifest?.flows?.[f.name]?.effects;
    if (stamped !== undefined) {
      map.set(f.name, createCapabilityToken(f.name, stamped));
      continue;
    }

    // Manifest extract succeeded (or an explicit Manifest was passed) but this
    // flow is absent from it — typically a framework / plugin Flow that lives
    // outside the app tree. Stamp an empty least-privilege token; do not hand
    // declare `effects: {}` on those Flows. Real fx usage still needs inference
    // (app source) or an explicit non-empty `effects` block.
    if (manifest !== undefined) {
      map.set(f.name, createCapabilityToken(f.name, {}));
      continue;
    }

    const strict = env === "prod" || (env === "dev" && options.docker === true);
    if (strict) {
      if (extractError !== undefined) {
        emitBootWarn(`oke boot: Manifest extract failed — ${extractError}`);
      }
      const extract =
        extractError !== undefined
          ? ` Manifest extract failed — ${extractError.length > 240 ? `${extractError.slice(0, 237)}...` : extractError}`
          : "";
      throwOke("NO_EFFECTS_DECLARED", { flow: f.name, extract });
    }
    if (!noEffectsWarned) {
      noEffectsWarned = true;
      const extractHint =
        extractError !== undefined ? ` Manifest extract failed (${extractError}).` : "";
      emitBootWarn(
        `oke boot: flow "${f.name}" (and possibly others) has no declared effects and no ` +
          "Manifest-derived effects — running with an OPEN capability token (every access " +
          "allowed, ledgered but not gated)." +
          extractHint +
          " Run `oke build`, or boot with `manifest` / `rootDir`, before deploying — " +
          "dev+compose/prod refuse to boot this way.",
      );
    }
    map.set(f.name, createCapabilityToken(f.name, undefined));
  }
  return map;
}

/** Per-process guard so the stale-barrel boot warning fires once. */
let staleAdoptBarrelWarned = false;

/** Reset the once-per-process stale-barrel warn latch (tests only). */
export function resetStaleAdoptBarrelWarnForTests(): void {
  staleAdoptBarrelWarned = false;
}

/**
 * Best-effort disk scan for `<rootDir>/src/flows/*` unit folders — mirrors
 * {@link tryAutoExtractManifest}'s lazy, defensive, never-throws posture and
 * the same `new URL` trick so the generator never enters the bundler graph
 * for apps that never opt into `rootDir`.
 *
 * @param rootDir - Project root to scan
 */
async function tryListFlowsUnits(rootDir: string): Promise<readonly string[] | undefined> {
  try {
    const href = new URL("../compiler/generate-adopt.ts", import.meta.url.replace(/\\/g, "/")).href;
    const { generateAdoptBarrel } = (await import(
      href
    )) as typeof import("../compiler/generate-adopt.ts");
    return (await generateAdoptBarrel({ rootDir })).units;
  } catch {
    return undefined;
  }
}

/**
 * Confirm every `src/flows/<unit>` folder on disk actually reached this
 * boot's adopted flows — the disk-file counterpart of a stale/missing
 * generated `.adopt()` barrel (`src/flows/index.ts`). A folder present
 * on disk with zero adopted flows under that unit means the barrel wasn't
 * regenerated (or was hand-edited) after the folder was added.
 *
 * Opt-in only via {@link BootOptions.rootDir} / `OKE_ROOT_DIR` (same gate as
 * {@link mintCapabilities}'s Manifest fallback) — never a filesystem read
 * the kernel performs on its own. `test` warns once per process; `prod`
 * (and `dev` with compose) fail loud (`OKE1030`) — same class as
 * `NO_EFFECTS_DECLARED`, never a silently-incomplete route table in a
 * deploy-shaped environment.
 *
 * @param flows - Adopted flows
 * @param env - Resolved {@link ConfigEnv}
 * @param rootDir - Explicit project root (falls back to `OKE_ROOT_DIR`)
 * @param docker - Compose infra active (`oke dev`)
 */
export async function assertAdoptBarrelFresh(
  flows: readonly AnyFlowDef[],
  env: ConfigEnv = "test",
  rootDir?: string,
  docker = false,
): Promise<void> {
  const dir = rootDir ?? process.env["OKE_ROOT_DIR"];
  if (!dir) return;

  const diskUnits = await tryListFlowsUnits(dir);
  if (diskUnits === undefined || diskUnits.length === 0) return;

  const adoptedUnits = new Set(
    flows.map((f) => f.unit).filter((u): u is string => u !== undefined),
  );
  const missing = diskUnits.filter((u) => !adoptedUnits.has(u));
  if (missing.length === 0) return;

  const strict = env === "prod" || (env === "dev" && docker);
  if (strict) {
    throwOke("ADOPT_BARREL_STALE", { unit: missing[0]! });
  }
  if (!staleAdoptBarrelWarned) {
    staleAdoptBarrelWarned = true;
    emitBootWarn(
      `oke boot: src/flows/${missing[0]} exists on disk but adopted no flows — the ` +
        '.adopt() barrel ("src/flows/index.ts") is stale. Run `oke dev` or `oke build` ' +
        "to regenerate it — dev+compose/prod refuse to boot this way.",
    );
  }
}

function isRunsRuntime(value: RunsRuntime | CreateRunsRuntimeOptions): value is RunsRuntime {
  return (
    typeof value === "object" &&
    value !== null &&
    "record" in value &&
    typeof (value as RunsRuntime).record === "function"
  );
}
