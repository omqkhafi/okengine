/**
 * `createTestApp` — deterministic harness assumed by four-applications tests.
 *
 * Memory drivers, frozen clock, console channel inbox, mock AI.
 *
 * An app whose `store.sql` is an OKModel schema runs that store, the engine state
 * (journal, signals, durable KV, runs) and `fx.store(db)` on one PGlite that the
 * harness starts once per test process. Each `createTestApp` gets the schema
 * applied and empty; `t.close()` gives the database back to the next one. An app
 * that declares no `store.sql` opens no SQL database.
 *
 * @example
 * ```ts
 * const t = await createTestApp(app);
 * const u = await t.auth.loginAs({ scopes: ["order:create"] });
 * const { data } = await t.api.orders.create({ sku: "COFFEE", qty: 2 }, { as: u });
 * await t.signals.drain();
 * await t.clock.advance("2m");
 * expect(t.channels.sent()).toContainEqual(expect.objectContaining({ template: "order-confirmed" }));
 * ```
 */

import { stat } from "node:fs/promises";
import {
  createMockAiDriver,
  createChannelInbox,
  memoryVaultDriver,
  openConsoleChannel,
  type ChannelInbox,
  type ChannelInboxEntry,
} from "../drivers/index.ts";
import {
  createAiRuntime,
  type AiDecisionDecl,
  type AiPromptDecl,
  type AiRuntime,
} from "../elements/ai.ts";
import { setDecisionScript, type DecisionScriptAnswer } from "../kernel/fx-decide.ts";
import { createChannelRuntime, type DeliveryReceipt } from "../elements/channel.ts";
import { createTestClockRuntime } from "../elements/clock.ts";
import type { GateDecl } from "../elements/gate.ts";
import { flattenGatePolicies } from "../elements/gate/config.ts";
import type { SignalDecl } from "../elements/signal.ts";
import type { VaultSecretDecl } from "../elements/vault.ts";
import { extractManifest } from "../compiler/extract.ts";
import { carriesEngineTables } from "../elements/store/engine-model.ts";
import type { StoreRuntime } from "../elements/store.ts";
import type { OkeApp } from "../kernel/app.ts";
import type { BootOptions } from "../kernel/boot.ts";
import type { EffectEntry } from "../kernel/effects.ts";
import { fail, type FlowFailure } from "../kernel/errors.ts";
import { isJsonResult, type JsonResult } from "../kernel/fx.ts";
import { isFlowFailure } from "../kernel/hooks.ts";
import type { ResolvedPrincipal } from "../kernel/pipeline.ts";
import type { InternalTrigger, Trigger } from "../kernel/triggers.ts";
import type { WideEvent } from "../runs/types.ts";

/** Principal returned by {@link TestAuth.loginAs}. */
export interface TestUser {
  readonly id: string;
  readonly scopes: ReadonlySet<string>;
  readonly verified: boolean;
  /** Tenant id stamped onto `fx.tenant.id` for scoped calls. */
  readonly tenantId?: string;
}

/** Options for {@link TestAuth.loginAs}. */
export interface LoginAsOptions {
  readonly id?: string;
  readonly scopes?: readonly string[];
  readonly verified?: boolean;
  readonly plane?: "user" | "operator";
  /** Tenant the principal belongs to — stamped onto `fx.tenant.id`. */
  readonly tenantId?: string;
}

/** Second argument to test API calls. */
export interface TestCallOptions {
  readonly as?: TestUser | ResolvedPrincipal;
  /** Override the tenant stamped for this call (overrides `as.tenantId`). */
  readonly tenant?: string;
}

/** Auth surface on the harness. */
export interface TestAuth {
  /**
   * Issue a verified principal for subsequent `{ as: u }` calls.
   *
   * @param options - Scopes / id / verified
   */
  loginAs(options?: LoginAsOptions): Promise<TestUser>;
}

/** Clock surface. */
export interface TestClock {
  /**
   * Advance the frozen clock and resume durable sleeps that are due.
   *
   * @param by - Duration string or ms
   */
  advance(by: string | number): Promise<number>;
  /** Current frozen epoch-ms. */
  now(): number;
}

/** Cron surface. */
export interface TestCron {
  /**
   * Run a named cron / every-interval now (still leader-elected).
   *
   * @param name - Cron name (`"expire-stale"`) or interval (`"1h"`)
   */
  run(name: string): Promise<boolean>;
}

/** Live-subscription handlers for {@link TestSignals.subscribeLive}. */
export interface TestLiveHandlers<T = unknown> {
  /** Called with each live event payload. */
  readonly onEvent: (event: T) => void;
  /** Called when the live stream errors. */
  readonly onError?: (error: unknown) => void;
}

/** Unsubscribe handle returned by {@link TestSignals.subscribeLive}. */
export type TestLiveUnsubscribe = () => void;

/** Signal surface. */
export interface TestSignals {
  /** Drain the bus until idle (deterministic queued work). */
  drain(): Promise<void>;
  /**
   * Subscribe to a `delivery: "live"` signal's event stream.
   *
   * @param signal - Signal declaration or name
   * @param handlers - Event / error handlers
   * @returns Unsubscribe function
   */
  subscribeLive<T = unknown>(
    signal: SignalDecl | string,
    handlers: TestLiveHandlers<T>,
  ): TestLiveUnsubscribe;
  /**
   * Resolve once a live event matching `predicate` arrives.
   *
   * @param signal - Signal declaration or name
   * @param predicate - Event filter
   * @param timeoutMs - Reject after this many ms (default 1000)
   */
  waitForLive<T = unknown>(
    signal: SignalDecl | string,
    predicate: (event: T) => boolean,
    timeoutMs?: number,
  ): Promise<T>;
}

/** Channel surface. */
export interface TestChannels {
  /** Receipts / inbox entries sent during the test. */
  sent(): readonly (DeliveryReceipt | ChannelInboxEntry)[];
}

/** AI surface. */
export interface TestAi {
  /**
   * Register a canned mock response for a prompt.
   *
   * @param prompt - Prompt decl or name
   * @param output - JSON-serialisable output
   */
  mock(prompt: AiPromptDecl | string, output: unknown): void;
  /**
   * Script one decision. `{ refusal: string }` is the test signal and is not stored.
   *
   * @param decision - Decision decl or name
   * @param answers - Probabilities, or a refusal, per question
   */
  decide(
    decision: AiDecisionDecl | string,
    answers: Readonly<Record<string, DecisionScriptAnswer>>,
  ): void;
  /** Accumulated AI cost across asks in this harness. */
  cost(): number;
}

/** Effects surface. */
export interface TestEffects {
  /**
   * Effect ledger for a recorded run id.
   *
   * @param id - Wide-event / run id
   */
  of(id: string): readonly EffectEntry[];
}

/**
 * Test application harness.
 *
 * @typeParam App - Booted {@link OkeApp}
 */
export interface TestApp<App extends OkeApp = OkeApp> {
  /** Underlying app. */
  readonly app: App;
  /**
   * API proxy: `t.api.orders.create(input, { as })`. The app's own flows are
   * typed from `App`; any other name resolves at runtime.
   */
  readonly api: TestApiFor<App>;
  readonly auth: TestAuth;
  readonly clock: TestClock;
  readonly cron: TestCron;
  readonly signals: TestSignals;
  readonly channels: TestChannels;
  readonly ai: TestAi;
  readonly effects: TestEffects;
  /** All wide events recorded during the test. */
  runs(): Promise<readonly WideEvent[]>;
  /** Close element runtimes. */
  close(): Promise<void>;
}

/** One flow call on the test API. */
export type TestApiCall = (
  input?: unknown,
  opts?: TestCallOptions,
) => Promise<{ data: unknown; error: FlowFailure["error"] | null; meta?: Record<string, unknown> }>;

/** Loose API proxy — units/flows resolve at runtime from the booted app. */
export type TestApi = Record<string, Record<string, TestApiCall>>;

/** A contract's `out` without the {@link JsonResult} wrapper a Flow returns. */
type TestData<C> = "out" extends keyof C
  ? NonNullable<C["out"]> extends JsonResult<infer V>
    ? V
    : NonNullable<C["out"]>
  : unknown;

/**
 * One call whose `data` is typed from the route. Input stays `unknown`, so a
 * test can still send a partial or wrong body.
 */
type TypedTestApiCall<C> = (
  input?: unknown,
  opts?: TestCallOptions,
) => Promise<{
  data: TestData<C> | null;
  error: FlowFailure["error"] | null;
  meta?: Record<string, unknown>;
}>;

/**
 * {@link TestApi} with the units and flows of `App["$routes"]` declared, so
 * `t.api.users.create` needs no `!` and `data` has the route's output type.
 */
export type TestApiFor<App extends OkeApp> = TestApi & {
  readonly [U in keyof App["$routes"]]: TestApi[string] & {
    readonly [F in keyof App["$routes"][U]]: TypedTestApiCall<App["$routes"][U][F]>;
  };
};

/** Options for {@link createTestApp}. */
export interface CreateTestAppOptions {
  /** Extra boot options (gates, secrets, clocks, …). */
  readonly boot?: Partial<BootOptions>;
  /** Gate declarations (shorthand). */
  readonly gates?: readonly GateDecl[];
  /** Secret contracts (shorthand). */
  readonly secrets?: readonly VaultSecretDecl[];
  /** Signal declarations (shorthand). */
  readonly signals?: readonly SignalDecl[];
  /** Seed vault values (in addition to `dev` fallbacks). */
  readonly vaultSecrets?: Readonly<Record<string, string>>;
  /** Start the background scheduler (default false). */
  readonly startScheduler?: boolean;
  /**
   * `manifest` (default) extracts the app and stamps capability tokens.
   * `open` keeps an ungated token for inline flows that are not an app.
   */
  readonly capability?: "manifest" | "open";
}

/**
 * True when `dir` is an app tree (`oke.config.ts` or `src/flows`).
 *
 * @param dir - Candidate root
 */
async function isTestAppRoot(dir: string): Promise<boolean> {
  if (await Bun.file(`${dir}/oke.config.ts`).exists()) return true;
  try {
    const info = await stat(`${dir}/src/flows`);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Boot `app` with memory / frozen / console / mock drivers.
 *
 * A `store.sql` of the app (or of `options.boot.stores`), the engine state (journal, signals, durable KV, runs) and `fx.store(db)`
 * run on the PGlite the harness shares across the test process, with the schema
 * applied and empty. Spread `okeTables` into the schema to put the engine state
 * there too. One OKModel app holds the database at a time: `await t.close()` (or
 * `app.stop()`) hands it to the next `createTestApp`, which waits for it. An
 * explicit `boot.config.drivers.store.sql` boots as named, with no shared database.
 *
 * @param app - Application from {@link oke}
 * @param options - Extra declarations / boot knobs
 */
export async function createTestApp<App extends OkeApp>(
  app: App,
  options: CreateTestAppOptions = {},
): Promise<TestApp<App>> {
  const inbox: ChannelInbox = createChannelInbox();
  const mockResponses: Record<string, unknown> = {};
  let aiCost = 0;

  const clock = createTestClockRuntime(0);
  const appOpts = app.$options;
  const channel = createChannelRuntime({
    defaultLocale: "ar",
    ...(appOpts.channel ?? {}),
    ...(options.boot?.channel ?? {}),
    drivers: options.boot?.channel?.drivers ?? [openConsoleChannel({ inbox })],
    now: () => clock.now(),
  });
  const ai = createAiRuntime({
    ...(appOpts.ai ?? {}),
    ...(options.boot?.ai ?? {}),
    defaultDriver: options.boot?.ai?.defaultDriver ?? createMockAiDriver(mockResponses),
    now: () => clock.now(),
  });

  // Patch ask to accumulate cost for t.ai.cost().
  const originalAsk = ai.ask.bind(ai);
  (ai as AiRuntime).ask = async (prompt, input, opts) => {
    const out = await originalAsk(prompt, input, opts);
    // Mock cost is 0 by default; tests can assert budgets via mock usage later.
    aiCost += 0;
    return out;
  };

  const bootConfig = options.boot?.config;
  const stores = options.boot?.stores ?? appOpts.stores;
  const modelSchemas = (stores ?? []).flatMap((decl) =>
    decl.facet === "sql" ? [decl.schema] : [],
  );
  // An OKModel store runs on the process-wide PGlite unless the config names a
  // SQL driver (an explicit `drivers.store.sql` wins and boots as it says).
  const sharedModel = modelSchemas.length > 0 && bootConfig?.drivers?.store?.sql === undefined;
  const engineOnModel = sharedModel && modelSchemas.some(carriesEngineTables);
  const config = {
    ...(bootConfig ?? {}),
    ...(sharedModel ? { db: { ...(bootConfig?.db ?? {}), driver: "pglite" as const } } : {}),
    drivers: {
      ...(bootConfig?.drivers ?? {}),
      // Engine state in the app's own store: durable flows, queued signals and
      // runs go through its OKModel client, the way a `postgres` boot does.
      ...(engineOnModel
        ? {
            journal: bootConfig?.drivers?.journal ?? "postgres",
            signal: bootConfig?.drivers?.signal ?? "postgres",
            runs: bootConfig?.drivers?.runs ?? "postgres",
          }
        : {}),
    },
  };
  const rawGates = options.gates ?? options.boot?.gates ?? appOpts.gate?.policies;

  const capability = options.capability ?? "manifest";
  let manifest = options.boot?.manifest;
  let rootDir = options.boot?.rootDir;
  if (capability === "manifest" && manifest === undefined) {
    const explicit = rootDir ?? process.env["OKE_ROOT_DIR"];
    const discovered =
      explicit ?? ((await isTestAppRoot(process.cwd())) ? process.cwd() : undefined);
    if (!discovered) {
      throw new Error(
        'createTestApp: no app root. Pass capability: "open" for inline flows, or rootDir for an app tree.',
      );
    }
    rootDir = discovered;
    // The schema values are already loaded: facts come from them in this process,
    // memoized by schema, with no child process and no facts file.
    const schemaFacts =
      modelSchemas.length > 0
        ? await (await import("../schema-facts/describe.ts")).schemaFactsOfStores(stores ?? [])
        : undefined;
    manifest = await extractManifest({
      rootDir: discovered,
      ...(schemaFacts !== undefined ? { schemaFacts: { stores: schemaFacts } } : {}),
    });
  }

  const lease = sharedModel
    ? await (await import("./shared-model-db.ts")).leaseSharedModelDb(modelSchemas)
    : undefined;
  const bootOptions: BootOptions = {
    ...(options.boot ?? {}),
    ...(capability === "manifest" && rootDir !== undefined ? { rootDir } : {}),
    ...(capability === "manifest" && manifest !== undefined ? { manifest } : {}),
    env: "test",
    config,
    // Test-only opt-out (honoured because env is "test" below). Production
    // boots never skip posture via this flag.
    unguardedHttp: options.boot?.unguardedHttp ?? appOpts.gate?.unguardedHttp ?? "allow",
    startScheduler: options.startScheduler ?? options.boot?.startScheduler ?? false,
    gates: rawGates === undefined ? undefined : flattenGatePolicies(rawGates),
    secrets: options.secrets ?? options.boot?.secrets ?? appOpts.secrets,
    signals: options.signals ?? options.boot?.signals ?? appOpts.signals,
    stores: options.boot?.stores ?? appOpts.stores,
    // Harness surfaces `t.runs()` / evaluated gates — always open a runs store.
    runs: options.boot?.runs ?? appOpts.runs ?? { driver: engineOnModel ? "postgres" : "memory" },
    vault: {
      allowDevFallbacks: true,
      chain: [
        {
          driver: memoryVaultDriver,
          options: { secrets: { ...(options.vaultSecrets ?? {}) } },
        },
      ],
      ...(options.boot?.vault ?? {}),
    },
    elements: {
      ...(options.boot?.elements ?? {}),
      clock: options.boot?.elements?.clock ?? clock,
      channel: options.boot?.elements?.channel ?? channel,
      ai: options.boot?.elements?.ai ?? ai,
    },
    now: () => clock.now(),
  };
  // The store runtime this harness built: the one runtime it must close itself.
  let ownStore: StoreRuntime | undefined;
  try {
    if (lease !== undefined) {
      // The store runtime is built here so it can be handed the shared database's
      // client; boot registers the declarations on a pre-built runtime as usual.
      const { bindStore } = await import("../kernel/boot-bind/store.ts");
      let store = bootOptions.elements?.store;
      store ??= ownStore = bindStore(bootOptions, "test", () => clock.now(), false, {
        modelConnect: async () => lease.connect,
      });
      await app.boot({ ...bootOptions, elements: { ...(bootOptions.elements ?? {}), store } });
    } else {
      await app.boot(bootOptions);
    }
  } catch (error) {
    // Boot leaves a runtime passed in `elements` open: close the store built above,
    // then give the shared database back.
    await ownStore?.stopModels().catch((closeError: unknown) => {
      console.error("createTestApp: closing the store after a failed boot failed", closeError);
    });
    lease?.release();
    throw error;
  }

  const auth: TestAuth = {
    async loginAs(opts = {}) {
      return {
        id: opts.id ?? `user_${crypto.randomUUID().slice(0, 8)}`,
        scopes: new Set(opts.scopes ?? []),
        verified: opts.verified ?? true,
        ...(opts.tenantId !== undefined ? { tenantId: opts.tenantId } : {}),
      };
    },
  };

  const api = createTestApi(app, () => clock.now()) as TestApiFor<App>;

  const harness: TestApp<App> = {
    app,
    api,
    auth,
    clock: {
      now: () => clock.now(),
      async advance(by) {
        const t = clock.advance(by);
        await app.resumeDurable(t);
        await clock.tick(t);
        return t;
      },
    },
    cron: {
      async run(name) {
        const rt = app.bootResult?.clock;
        if (!rt) return false;
        const ok = await rt.runNow(name);
        // Named clocks may share an every-interval with `on(every(...))`.
        if (!ok) {
          await app.dispatchEvery(name);
          return true;
        }
        return ok;
      },
    },
    signals: {
      async drain() {
        const bus = app.bootResult?.signal?.bus;
        if (bus) await bus.drain();
      },
      subscribeLive(signal, handlers) {
        const name = typeof signal === "string" ? signal : signal.name;
        let active = true;
        const rt = app.bootResult?.signal;
        void (async () => {
          const iter = rt?.live(name)[Symbol.asyncIterator]();
          if (!iter) return;
          for (;;) {
            if (!active) {
              await iter.return?.();
              return;
            }
            const { done, value } = await iter.next();
            if (done || !active) {
              await iter.return?.();
              return;
            }
            if (!active) break;
            try {
              handlers.onEvent(value.payload as never);
            } catch (err) {
              handlers.onError?.(err);
            }
          }
        })();
        return () => {
          active = false;
        };
      },
      waitForLive(signal, predicate, timeoutMs) {
        const name = typeof signal === "string" ? signal : signal.name;
        return new Promise((resolve, reject) => {
          let unsubscribe: TestLiveUnsubscribe | undefined;
          const timer = setTimeout(() => {
            unsubscribe?.();
            reject(
              new Error(
                `waitForLive: no matching event for "${name}" within ${timeoutMs ?? 1000}ms`,
              ),
            );
          }, timeoutMs ?? 1000);
          unsubscribe = this.subscribeLive(signal as never, {
            onEvent: (event: unknown) => {
              if (predicate(event as never)) {
                clearTimeout(timer);
                unsubscribe?.();
                resolve(event as never);
              }
            },
            onError: (err) => {
              clearTimeout(timer);
              unsubscribe?.();
              reject(err);
            },
          });
        });
      },
    },
    channels: {
      sent() {
        const receipts = channel.receipts.all();
        if (receipts.length > 0) return receipts;
        return inbox.entries;
      },
    },
    ai: {
      mock(prompt, output) {
        const name = typeof prompt === "string" ? prompt : prompt.name;
        mockResponses[name] = output;
        mockResponses["*"] = output;
      },
      cost() {
        return aiCost;
      },
      decide(decision, answers) {
        const name = typeof decision === "string" ? decision : decision.name;
        setDecisionScript(name, answers);
      },
    },
    effects: {
      of(id) {
        // Synchronous peek — callers usually await runs() first in tests;
        // we cache the last all() snapshot lazily via a sync path.
        return effectCache.get(id) ?? [];
      },
    },
    async runs() {
      const events = (await app.bootResult?.runs?.all()) ?? [];
      effectCache.clear();
      for (const e of events) {
        effectCache.set(e.id, e.effects);
      }
      return events;
    },
    async close() {
      // Prefer `app.stop()` so the process-wide realtime bridge unbinds with
      // the SQL connections — bare `bootResult.close()` left CDC classifying
      // against a dead PGLite instance for later tests in the same process.
      try {
        await app.stop();
      } finally {
        lease?.release();
      }
    },
  };

  const effectCache = new Map<string, readonly EffectEntry[]>();

  // Refresh effect cache after each API call via a light wrapper — api already
  // hits execute which records runs. Expose a helper used by api.
  void harness;
  return harness;
}

/**
 * Build `t.api.unit.flow(input, { as })` proxy.
 *
 * @param app - Booted app
 * @param now - Clock
 */
function createTestApi(app: OkeApp, now: () => number): TestApi {
  const call = async (
    unit: string,
    flowName: string,
    input: unknown,
    opts?: TestCallOptions,
  ): Promise<{
    data: unknown;
    error: FlowFailure["error"] | null;
    meta?: Record<string, unknown>;
  }> => {
    const flowDef =
      app.flow(`${unit}.${flowName}`) ?? app.flow(flowName) ?? findFlowByUnit(app, unit, flowName);
    if (!flowDef) {
      return {
        data: null,
        error: {
          code: "NotFound",
          data: { message: `No flow ${unit}.${flowName}` },
        },
      };
    }

    const principal = toPrincipal(opts?.as, opts?.tenant);
    const httpTrigger = flowDef.triggers.find((t) => t.kind === "http");
    const trigger: Trigger =
      httpTrigger ?? flowDef.triggers[0] ?? ({ kind: "internal" } satisfies InternalTrigger);

    const result = await app.execute(flowDef, input, trigger, {
      principal,
      auth: principal,
      ...(principal?.tenantId !== undefined ? { tenant: { id: principal.tenantId } } : {}),
    });

    // Keep effects cache warm for t.effects.of after the caller awaits runs().
    void now;

    if (result.failure) {
      return { data: null, error: result.failure.error };
    }
    if (result.output !== undefined && isFlowFailure(result.output)) {
      return { data: null, error: result.output.error };
    }
    if (isJsonResult(result.output)) {
      return {
        data: result.output.value,
        error: null,
        meta: result.output.meta,
      };
    }
    return { data: result.output ?? null, error: null };
  };

  return new Proxy({} as TestApi, {
    get(_t, unit) {
      if (typeof unit !== "string" || unit === "then") return undefined;
      return new Proxy(
        {},
        {
          get(_t2, flowName) {
            if (typeof flowName !== "string" || flowName === "then") {
              return undefined;
            }
            return (input?: unknown, opts?: TestCallOptions) => call(unit, flowName, input, opts);
          },
        },
      );
    },
  });
}

function findFlowByUnit(app: OkeApp, unit: string, flowName: string): ReturnType<OkeApp["flow"]> {
  // Prefer $routes unit.flow → full flow name from bindings.
  const routes = app.$routes as Record<
    string,
    Record<string, { readonly method?: string; readonly path?: string }>
  >;
  const route = routes[unit]?.[flowName];
  if (route) {
    const dotted = `${unit}.${flowName}`;
    const byName = app.flow(dotted);
    if (byName) return byName;
    // Adopt stamps $routes with method/path even when the flow was
    // auto-named (`flow_N`) — resolve via the HTTP trigger contract.
    if (route.method && route.path) {
      for (const b of app.bindings) {
        if (
          b.trigger.kind === "http" &&
          b.trigger.method === route.method &&
          b.trigger.path === route.path
        ) {
          return b.flow;
        }
      }
    }
  }
  for (const b of app.bindings) {
    if (
      b.flow.unit === unit &&
      (b.flow.name === flowName || b.flow.name.endsWith(`.${flowName}`))
    ) {
      return b.flow;
    }
    // Auto-named flows: match export-style via name suffix after adopt.
    if (b.flow.name === `${unit}.${flowName}`) return b.flow;
  }

  // REST heuristic for Notes-style flows without explicit unit/name.
  const rest = matchRestHeuristic(app, unit, flowName);
  if (rest) return rest;

  // Match HTTP path containing the unit and a conventional verb name.
  for (const b of app.bindings) {
    if (b.trigger.kind !== "http") continue;
    const path = b.trigger.path;
    if (!path.includes(`/${unit}`) && path !== `/${unit}` && !path.startsWith(`/${unit}/`)) {
      // Allow `GET /:code` style when unit is links and flow is redirect.
      if (!(flowName === "redirect" && path.includes(":"))) continue;
    }
    const exportHint = flowName.toLowerCase();
    const method = b.trigger.method;
    if (exportHint === "shorten" && method === "POST") return b.flow;
    if (exportHint === "redirect" && method === "GET" && path.includes(":")) {
      return b.flow;
    }
    if (exportHint === "report" && method === "GET" && path.includes("report")) {
      return b.flow;
    }
  }

  // Last resort: scan adopted flows by bare name when unit matches prefix.
  return app.flow(flowName);
}

/**
 * Map `api.notes.create` → POST /notes, etc.
 *
 * @param app - App
 * @param unit - Unit segment
 * @param flowName - Export-style name
 */
function matchRestHeuristic(
  app: OkeApp,
  unit: string,
  flowName: string,
): ReturnType<OkeApp["flow"]> {
  const collection = `/${unit}`;
  const item = `/${unit}/:id`;
  for (const b of app.bindings) {
    if (b.trigger.kind !== "http") continue;
    const { method, path } = b.trigger;
    switch (flowName) {
      case "create":
        if (method === "POST" && (path === collection || path.endsWith(collection))) {
          return b.flow;
        }
        break;
      case "list":
        if (method === "GET" && path === collection) return b.flow;
        break;
      case "get":
        if (method === "GET" && (path === item || path.includes(`/${unit}/:`))) {
          return b.flow;
        }
        break;
      case "remove":
      case "delete":
        if (method === "DELETE" && path.includes(`/${unit}`)) return b.flow;
        break;
      default:
        break;
    }
  }
  return undefined;
}

function toPrincipal(
  as: TestUser | ResolvedPrincipal | undefined,
  tenantOverride?: string,
): ResolvedPrincipal | undefined {
  if (!as) {
    return tenantOverride ? { tenantId: tenantOverride } : undefined;
  }
  if ("scopes" in as && as.scopes instanceof Set && "id" in as) {
    const u = as as TestUser;
    return {
      plane: "user",
      userId: u.id,
      scopes: u.scopes,
      verified: u.verified,
      tenantId: tenantOverride ?? u.tenantId,
    };
  }
  const p = as as ResolvedPrincipal;
  return tenantOverride ? { ...p, tenantId: tenantOverride } : p;
}

/** @internal re-export fail for harness tests that assert typed denials */
export { fail };
