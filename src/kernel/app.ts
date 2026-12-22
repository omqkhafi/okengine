/**
 * `oke({ name })` — the application shell.
 *
 * Adopts bindings from {@link on}, builds the HTTP router, compiles
 * per-route parse/validate handlers (AoT or dynamic), runs the hook
 * pipeline, and wires `fx.call` to untriggered (and triggered) flows.
 */

import type { JobVia } from "./principal.ts";
import { bindAgentApprovalFlows } from "../elements/ai/approval-http.ts";
import type { CompiledRoute } from "../compiler/aot.ts";
import { accumulateAdoptArgs, type RuntimeRouteMap } from "./adopt-routes.ts";
// `./boot.ts` pulls in every element + driver module (vault, store, signal,
// clock, gate, channel, ai, runs) — a type-only import here keeps that whole
// graph out of the cold-start path; `doBoot` below loads it lazily, only
// when an app actually boots (AGENTS.md / unified-theory budget: cold start < 75 ms).
import type { CapabilityToken } from "./capability.ts";
import type { AppAuthBinding } from "./auth-resolve.ts";
import type { AuthHttpMaterialization } from "../auth/bindings.ts";
import type { WiredGateAuth } from "./app-auth.ts";
import { requirePackageModule } from "../shared/lazy-src.ts";
import { isFlow, type AnyFlowDef } from "./flow.ts";
import type { NamedRef } from "./fx.ts";
import { OkeError } from "./errors.ts";
import { FLOW_NAME_DUPLICATE } from "./errors-flow-name.ts";
import { consumeRegisteredFlowUnits } from "./flow-units.ts";
import type { HookMap } from "./hooks.ts";
import {
  createMemoryJournalStore,
  clearJournalHeartbeats,
  JOURNAL_DEFAULT_LEASE_MS,
  type JournalStore,
} from "./journal.ts";
import { releaseInstanceLeases } from "./graceful-shutdown.ts";
import { mintInstanceId } from "./instance-id.ts";
import type { JournalRuntime } from "./boot-bind/journal.ts";
import { listBindings, resetBindings, type Binding } from "./on.ts";
import { appPluginScope, applyPlugin, flowPluginScope, unitPluginScope } from "./plug.ts";
import type { PluginDef } from "./plugin.ts";
import type { PluginScope } from "./registry.ts";
import { createPluginRegistry } from "./registry.ts";
import { createRouter, type Router } from "./router.ts";
import type { InternalTrigger, SignalAsTrigger, Trigger } from "./triggers.ts";
import type {
  OkeOptions,
  OkeApp,
  RoutesFromRegisteredUnits,
  UnitHooks,
  ExecuteResult,
} from "./app/types.ts";
import { resolveDeclarations } from "./app/declarations.ts";
import {
  assertHttpBindingReady,
  registerHttpRoute,
  registerMcpTool,
  assertElementFlowNamed,
  registerOnceSignalBinding,
  drainGeneratedUnits,
} from "./app/register.ts";
import { mirrorAuthCookies } from "./app/auth-cookies.ts";
import type { AppState } from "./app/state.ts";
import { execute } from "./app/execute.ts";
import { doBoot } from "./app/boot.ts";
import { resumeDurable } from "./app/durable.ts";
import { loadFx } from "./app-load.ts";
import { handleFetch } from "./app/fetch.ts";
import { grantsOfJob, runCdcFlow } from "./app/jobs.ts";

export type { CdcOp, CdcPayload } from "./cdc-payload.ts";
export type {
  ExecuteExtras,
  ExecuteResult,
  OkeApp,
  OkeOptions,
  ReadyState,
  RegisteredFlowUnits,
  RoutesFromRegisteredUnits,
  UnitHooks,
} from "./app/types.ts";

/**
 * Create an application. Adopts bindings registered via {@link on}.
 * Drains {@link registerFlowUnits} into `$routes` unless `registry: "ignore"`.
 *
 * @param options - App name and router preset
 */
export function oke(
  options: OkeOptions & { readonly registry: "ignore" },
): OkeApp<Record<string, never>, Record<string, never>>;
export function oke(options: OkeOptions): OkeApp<{}, RoutesFromRegisteredUnits>;
export function oke(options: OkeOptions): OkeApp {
  const aot = options.aot !== false;
  // Its identity is this instance: open live reads are counted against it.
  const liveLimits = { ...options.config?.live };
  const registry = options.registry ?? "consume";
  const adopted: Binding[] =
    registry === "ignore"
      ? [...(options.bindings ?? [])]
      : [...listBindings(), ...(options.bindings ?? [])];
  if (registry === "consume") resetBindings();

  const declarations = resolveDeclarations(options, registry);
  const { effectiveSignals, gateConfig, $options } = declarations;

  const appHooks: HookMap = {};
  const unitHooks = new Map<string, HookMap>();
  const flowsByName = new Map<string, AnyFlowDef>();
  const compiled = new WeakMap<Binding, CompiledRoute>();
  const pluginRegistry = createPluginRegistry();
  const flushedPlugins = new WeakMap<AnyFlowDef, Set<PluginDef>>();
  /** Runtime route table — types accumulate on the returned {@link OkeApp}. */
  const routes: RuntimeRouteMap = {};

  let authMaterialization: AuthHttpMaterialization | undefined;
  let wiredAuth: WiredGateAuth | undefined;
  let authBinding: AppAuthBinding | undefined;
  if (gateConfig.auth) {
    const { wireGateAuth } = requirePackageModule<typeof import("./app-auth.ts")>(
      "kernel/app-auth",
      "app-auth",
    );
    wiredAuth = wireGateAuth({
      gateConfig: { ...gateConfig, auth: gateConfig.auth },
      now: options.fx?.now,
    });
    authMaterialization = wiredAuth.materialization;
    authBinding = wiredAuth.authBinding;
    if (authMaterialization) {
      adopted.push(...authMaterialization.bindings);
    }
    if (wiredAuth.authPlugin) {
      applyPlugin(pluginRegistry, wiredAuth.authPlugin, appPluginScope);
    }
  }

  const smart = createRouter<Binding>(options.router ?? "default");
  const seenHttpRoutes = new Set<string>();
  const seenLiveExposures = new Map<string, string>();
  const seenMcpTools = new Set<string>();
  const mcpToolsByName = new Map<string, Binding>();
  const onceBySignal = new Map<string, string>();
  const signalDeliveryByName = new Map<string, string>();
  for (const decl of effectiveSignals) {
    signalDeliveryByName.set(decl.name, decl.delivery);
  }
  for (const b of adopted) {
    if (b.trigger.kind === "http") {
      assertHttpBindingReady(b);
      registerHttpRoute(
        b,
        seenHttpRoutes,
        seenLiveExposures,
        smart,
        compiled,
        aot,
        options.maxRequestBodySize,
      );
    }
    if (b.trigger.kind === "mcp") {
      registerMcpTool(b, seenMcpTools, mcpToolsByName);
    }
    if (b.trigger.kind === "signal" || b.trigger.kind === "clock" || b.trigger.kind === "every") {
      assertElementFlowNamed(b);
    }
    if (b.trigger.kind === "signal") {
      registerOnceSignalBinding(b, onceBySignal, signalDeliveryByName);
    }
  }
  // Defer SmartRouter selection until first match so `.plug()` can still
  // contribute auth-method Bindings before traffic (plan Phase 2).
  const router: Router<Binding> = smart;

  bindAgentApprovalFlows(adoptBinding);

  function adoptBinding(b: Binding): void {
    adopted.push(b);
    registerFlow(b.flow);
    if (b.trigger.kind === "http") {
      assertHttpBindingReady(b);
      registerHttpRoute(
        b,
        seenHttpRoutes,
        seenLiveExposures,
        smart,
        compiled,
        aot,
        options.maxRequestBodySize,
      );
    }
    if (b.trigger.kind === "mcp") {
      registerMcpTool(b, seenMcpTools, mcpToolsByName);
    }
    if (b.trigger.kind === "signal" || b.trigger.kind === "clock" || b.trigger.kind === "every") {
      assertElementFlowNamed(b);
    }
    if (b.trigger.kind === "signal") {
      registerOnceSignalBinding(b, onceBySignal, signalDeliveryByName);
    }
  }

  // Phase 1a: mirror tokens into Set-Cookie when gate.auth.cookies.enabled.
  if (gateConfig.auth?.cookies.enabled) mirrorAuthCookies(gateConfig, appHooks);

  /** Attach a plugin; `mcpOauth` also binds its tokens to `gate.auth`. */
  function attachPlugin(pluginDef: PluginDef, scope: PluginScope): void {
    wiredAuth?.bindPluginOAuth(pluginDef);
    applyPlugin(pluginRegistry, pluginDef, scope);
  }

  function flushFlowPlugins(flowDef: AnyFlowDef): void {
    let done = flushedPlugins.get(flowDef);
    if (!done) {
      done = new Set();
      flushedPlugins.set(flowDef, done);
    }
    for (const p of flowDef.pendingPlugins) {
      if (done.has(p)) continue;
      done.add(p);
      attachPlugin(p, flowPluginScope(flowDef));
    }
  }

  function registerFlow(flowDef: AnyFlowDef): void {
    const existing = flowsByName.get(flowDef.name);
    if (existing && existing !== flowDef && flowDef.name) {
      throw new OkeError(FLOW_NAME_DUPLICATE, { flow: flowDef.name });
    }
    flowsByName.set(flowDef.name, flowDef);
    flushFlowPlugins(flowDef);
  }

  for (const b of adopted) {
    registerFlow(b.flow);
  }

  if (registry !== "ignore") {
    const generatedUnits = consumeRegisteredFlowUnits();
    drainGeneratedUnits(generatedUnits, routes, registerFlow);
  }

  // --- boot (vault → store → signal → clock → channel → AI → runs → caps) ---
  // Fallback journal for pre-boot / `autoBoot: false` unit tests. A booted
  // app replaces this with the bound `drivers.journal` store (postgres etc.).
  // Constructed on first use so non-durable HTTP apps skip the alloc.
  let fallbackJournalStore: JournalStore | undefined;
  const processInstanceId = mintInstanceId();
  const fallbackJournalInstanceId = processInstanceId;
  const EMPTY_CAPABILITIES: ReadonlyMap<string, CapabilityToken> = new Map();

  const state: AppState = {
    ...declarations,
    options,
    aot,
    liveLimits,
    adopted,
    appHooks,
    unitHooks,
    flowsByName,
    compiled,
    pluginRegistry,
    routes,
    router,
    authMaterialization,
    wiredAuth,
    authBinding,
    bootResult: undefined,
    cdcFeed: undefined,
    bootPromise: undefined,
    readyState: "booting",
    bootEnv: options.env,
    searchEmbedFlowsBound: false,
    decisionFlowsBound: false,
    processInstanceId,
    sleepingRuns: new Map(),
    inflightRuns: new Set(),
    warnedOrphanRuns: new Set(),
    learnedTier1Reads: new Map(),
    activeJournal,
    registerFlow,
    adoptBinding,
    execute: (flowDef, input, trigger, extras) => execute(state, flowDef, input, trigger, extras),
    get app() {
      return app;
    },
  };

  /** Active journal: the boot-bound store once available, else the fallback. */
  function activeJournal(): {
    readonly store: JournalStore;
    readonly instanceId: string;
    readonly leaseMs: number;
  } {
    const bound: JournalRuntime | undefined = state.bootResult?.journal;
    if (bound) {
      return { store: bound.store, instanceId: bound.instanceId, leaseMs: bound.leaseMs };
    }
    fallbackJournalStore ??= createMemoryJournalStore();
    return {
      store: fallbackJournalStore,
      instanceId: fallbackJournalInstanceId,
      leaseMs: JOURNAL_DEFAULT_LEASE_MS,
    };
  }

  const app: OkeApp = {
    name: options.name,
    aot,
    $routes: routes as OkeApp["$routes"],
    router,
    bindings: adopted,
    $options,
    plugins: pluginRegistry,
    get booted() {
      return state.bootResult !== undefined;
    },
    get readyState() {
      return state.readyState;
    },
    get bootResult() {
      return state.bootResult;
    },
    get elements() {
      if (!state.bootResult) return undefined;
      return {
        vault: state.bootResult.vault,
        store: state.bootResult.store,
        signal: state.bootResult.signal,
        clock: state.bootResult.clock,
        gate: state.bootResult.gate,
        channel: state.bootResult.channel,
        ai: state.bootResult.ai,
        runs: state.bootResult.runs,
        ...(state.bootResult.journal ? { journal: state.bootResult.journal } : {}),
        ...(state.bootResult.instances ? { instances: state.bootResult.instances } : {}),
      };
    },
    get capabilities() {
      return state.bootResult?.capabilities ?? EMPTY_CAPABILITIES;
    },
    async boot(overrides) {
      if (state.bootResult) return app;
      if (!state.bootPromise) {
        state.bootPromise = doBoot(state, overrides);
      }
      await state.bootPromise;
      return app;
    },
    async stop() {
      if (!state.bootResult) return;
      clearJournalHeartbeats();
      state.bootResult.stopScheduler();
      // The change feed stops before the store and the queue close under it.
      if (state.cdcFeed) {
        const stopping = state.cdcFeed;
        state.cdcFeed = undefined;
        await stopping.stop();
      }
      // Open live reads end before the store closes under their watches.
      (await import("./live-read.ts")).closeLiveReads(liveLimits);
      // Proactive lease release so survivors need not wait for TTL reclaim.
      await releaseInstanceLeases({
        bootResult: {
          signal: state.bootResult.signal,
          clock: state.bootResult.clock,
          journal: state.bootResult.journal,
          instances: state.bootResult.instances,
        },
        stop: async () => {},
      });
      await state.bootResult.close();
      state.bootResult = undefined;
      state.bootPromise = undefined;
      state.readyState = "booting";
    },
    get authBinding() {
      return state.authBinding;
    },
    apiKeys: gateConfig.auth?.apiKeyStore,
    /** Shared identity store when `gate.auth` is enabled. */
    identities: gateConfig.auth?.identities,
    resumeDurable: (now) => resumeDurable(state, now),
    plug(pluginDef) {
      const before = new Set(pluginRegistry.bindingContributions().map((b) => b.flow.name));
      attachPlugin(pluginDef, appPluginScope);
      for (const b of pluginRegistry.bindingContributions()) {
        if (before.has(b.flow.name)) continue;
        adoptBinding(b);
      }
      // Decorations accumulate on the interface; runtime object is unchanged.
      return app as never;
    },
    pluginCapabilities() {
      return pluginRegistry.capabilities();
    },
    hook(stage, fn) {
      const list = appHooks[stage] ?? (appHooks[stage] = []);
      list.push(fn);
      return app;
    },
    unit(name) {
      let bag = unitHooks.get(name);
      if (!bag) {
        bag = {};
        unitHooks.set(name, bag);
      }
      const handle: UnitHooks = {
        hook(stage, fn) {
          const list = bag![stage] ?? (bag![stage] = []);
          list.push(fn);
          return handle;
        },
        plug(pluginDef) {
          attachPlugin(pluginDef, unitPluginScope(name));
          return handle as never;
        },
      };
      return handle;
    },
    flow(ref) {
      if (isFlow(ref)) return flowsByName.get(ref.name) ?? ref;
      return flowsByName.get(loadFx().resolveName(ref as NamedRef));
    },
    adopt(...args: readonly unknown[]) {
      const flows = accumulateAdoptArgs(args, routes);
      for (const flowDef of flows) {
        registerFlow(flowDef);
      }
      // Route map types accumulate on the interface; runtime `routes` mutates in place.
      return app as never;
    },
    execute: state.execute,
    fetch: (request) => handleFetch(state, request),
    async dispatchSignal(signal, payload, meta) {
      const name = loadFx().resolveName(signal);
      const results: ExecuteResult[] = [];
      // Grants are read from the live registration on every attempt, so a
      // retry after they were narrowed runs with the narrower set.
      const grants = grantsOfJob(state, undefined, { kind: "signal", name });
      const origin = meta?.origin;
      for (const b of adopted) {
        if (b.trigger.kind === "signal" && b.trigger.name === name) {
          results.push(
            await state.execute(b.flow, payload, b.trigger as SignalAsTrigger, {
              ...(meta?.parentRunId !== undefined ? { parentId: meta.parentRunId } : {}),
              ...(origin !== undefined ? { tenant: { id: origin.tenant } } : {}),
              job: {
                handler: b.flow.name,
                grants,
                via: { kind: "signal", name },
                ...(origin !== undefined ? { origin } : {}),
              },
            }),
          );
        }
      }
      return results;
    },
    async dispatchEvery(interval, extras) {
      const results: ExecuteResult[] = [];
      for (const b of adopted) {
        if (
          (b.trigger.kind === "clock" && b.trigger.name === interval) ||
          (b.trigger.kind === "every" && b.trigger.interval === interval)
        ) {
          const via: JobVia | undefined =
            b.trigger.kind === "clock" ? { kind: "clock", name: b.trigger.name } : undefined;
          results.push(
            await state.execute(b.flow, undefined, b.trigger, {
              ...extras,
              job: {
                handler: b.flow.name,
                grants: grantsOfJob(state, b.flow, via),
                ...(via !== undefined ? { via } : {}),
              },
            }),
          );
        }
      }
      return results;
    },
    async dispatchCdc(tableName, payload) {
      const results: ExecuteResult[] = [];
      for (const b of adopted) {
        if (b.trigger.kind !== "cdc" || b.trigger.table !== tableName) continue;
        results.push(await runCdcFlow(state, b, { ...payload, table: tableName }));
      }
      return results;
    },
    async call(ref, input) {
      const flowDef = isFlow(ref)
        ? (flowsByName.get(ref.name) ?? ref)
        : flowsByName.get(loadFx().resolveName(ref as NamedRef));
      if (!flowDef) {
        return undefined;
      }
      registerFlow(flowDef);
      const trigger: Trigger =
        flowDef.triggers[0] ?? ({ kind: "internal" } satisfies InternalTrigger);
      const result = await state.execute(flowDef, input, trigger);
      if (result.failure) return result.failure;
      if (result.ctx.error !== undefined) throw result.ctx.error;
      return result.output;
    },
    resolveMcpTool(name) {
      return mcpToolsByName.get(name)?.flow;
    },
    compiledFor(binding) {
      return compiled.get(binding);
    },
  };

  return app;
}
