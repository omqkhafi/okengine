/**
 * App boot: posture checks, element binding, change feed, and the scheduler handlers.
 *
 * @module
 */

import type { BootOptions, BootResult } from "../boot.ts";
import { catalogFromTemplates, mergeTemplateCatalogs } from "../../elements/channel/declare.ts";
import type { SqlStoreDecl } from "../../elements/store/declare.ts";
import { clearJournalHeartbeats, hasJournalLease } from "../journal.ts";
import { releaseInstanceLeases } from "../graceful-shutdown.ts";
import type { CdcTrigger } from "../triggers.ts";
import type { SignalOrigin } from "../../drivers/signal-types.ts";
import type { CdcPayload } from "../cdc-payload.ts";
import type { AppState } from "./state.ts";
import {
  loadDecisionBind,
  loadAppTenant,
  loadBoot,
  loadDecisionCertificate,
  loadDecisionLabels,
  loadDecisionLabelStore,
  loadFxDecideModule,
} from "../app-load.ts";
import { runCdcFlow } from "./jobs.ts";
import { resumeOrphanedDurableRuns } from "./durable.ts";

/**
 * Register the decision aggregate, drift monitor, and candidate route
 * when any decision declares autonomy.
 *
 * @param manifest - Boot manifest
 */
async function ensureDecisionFlows(
  state: AppState,
  manifest: BootOptions["manifest"] | undefined,
): Promise<void> {
  if (state.decisionFlowsBound || !manifest) return;
  const { bindDecisionFlows, manifestHasDecisionAutonomy } = loadDecisionBind();
  if (!manifestHasDecisionAutonomy(manifest)) {
    state.decisionFlowsBound = true;
    return;
  }
  bindDecisionFlows(state.adoptBinding, manifest);
  state.decisionFlowsBound = true;
}
/**
 * Auto-register hybrid-search embed CDC flows when any `.embed()` column
 * exists. Lazy-loads search-bind so edge graphs without search stay lean.
 * Requires an explicit Manifest on `oke({ manifest })` / boot overrides —
 * does not AoT-extract the project tree (that path is for capability stamping).
 *
 * @param manifest - Boot / options Manifest (optional)
 */
async function ensureSearchEmbedFlows(
  state: AppState,
  manifest: BootOptions["manifest"] | undefined,
): Promise<void> {
  if (state.searchEmbedFlowsBound || !manifest) return;
  const { tablesNeedingSearchEmbed } = await import("../../elements/store/search-embed-flow.ts");
  if (tablesNeedingSearchEmbed(manifest).length === 0) {
    state.searchEmbedFlowsBound = true;
    return;
  }
  const { bindSearchEmbedFlows } = await import("../../elements/store/search-bind.ts");
  bindSearchEmbedFlows(state.adoptBinding, manifest);
  state.searchEmbedFlowsBound = true;
}

async function handleCronFire(state: AppState, name: string): Promise<void> {
  const { gateConfig, app } = state;
  const extras = gateConfig.auth?.tenant
    ? (loadAppTenant().w(0, name) as { readonly tenant: { readonly id: string } } | undefined)
    : undefined;
  await app.dispatchEvery(name, extras);
  // Named clocks (e.g. `clock("expire-stale", { every: "1h" })`) reconcile
  // to a store row whose effective interval may differ from the cron name.
  const row = await state.bootResult?.clock?.store.get(name);
  if (row?.effectiveEvery && row.effectiveEvery !== name) {
    await app.dispatchEvery(row.effectiveEvery, extras);
  }
}

/** One job from the change feed: a failure throws, so the queue retries it and then dead-letters it. */
async function handleCdcJob(
  state: AppState,
  flow: string,
  payload: CdcPayload,
  origin?: SignalOrigin,
): Promise<void> {
  const binding = state.adopted.find((b) => b.trigger.kind === "cdc" && b.flow.name === flow);
  if (binding === undefined) return;
  const result = await runCdcFlow(state, binding, payload, origin);
  if (result.ctx.error !== undefined) throw result.ctx.error;
  if (result.failure) {
    throw new Error(
      `changed() flow "${flow}" failed on ${payload.op} of ${payload.table}: ${JSON.stringify(result.failure)}`,
    );
  }
}

/**
 * Boot the app. A failed start leaves nothing open, and the next explicit
 * `boot()` tries again (a lazy boot keeps the first failure).
 *
 * @param state - App state
 * @param overrides - Boot options over the app's own
 */
export async function doBoot(
  state: AppState,
  overrides?: Partial<BootOptions>,
): Promise<BootResult> {
  state.bootFailed = false;
  try {
    return await bootSteps(state, overrides);
  } catch (error) {
    state.bootFailed = true;
    throw error;
  }
}

async function bootSteps(
  state: AppState,
  overrides: Partial<BootOptions> | undefined,
): Promise<BootResult> {
  const {
    options,
    adopted,
    flowsByName,
    pluginRegistry,
    gateConfig,
    authMaterialization,
    wiredAuth,
    effectiveStores,
    effectiveSecrets,
    effectiveSignals,
    effectiveClocks,
    effectiveChannel,
    effectiveAi,
    withRequiredEnv,
    processInstanceId,
  } = state;
  const { bootApplication, resolveElementNeeds } = loadBoot();
  const { assertHttpGatePosture } = await import("../../elements/gate/boot.ts");
  const { assertPluginNeeds, buildAvailableNeedTokens } = await import("../plugin-needs.ts");
  const dockerFlag =
    overrides?.docker === true ||
    (overrides?.docker !== false &&
      (options.docker === true || (options.docker !== false && process.env.OKE_DOCKER === "1")));
  // Mirror bootApplication: prod / compose-dev / else test (PGLite + memory).
  state.bootEnv =
    overrides?.env ??
    options.env ??
    (process.env.NODE_ENV === "production" ? "prod" : dockerFlag ? "dev" : "test");

  // Prod without a real secret fails even if construction minted a dev secret.
  if (gateConfig.auth?.secretMinted && state.bootEnv === "prod") {
    throw new Error(
      "gate.auth: secret is required in production (set gate.auth.secret or OKE_AUTH_SECRET)",
    );
  }

  const unguardedHttp = overrides?.unguardedHttp ?? gateConfig.unguardedHttp ?? "deny";
  await ensureDecisionFlows(state, overrides?.manifest ?? options.manifest);
  // Auth bindings are in `adopted` — missing posture fails with GateBootError.
  assertHttpGatePosture(adopted, { unguardedHttp, env: state.bootEnv });

  const caps = pluginRegistry.capabilities();
  const pluginNames = new Set(Object.keys(caps));

  // Soft-require csrf when gate.auth.cookies.enabled (cookie sessions need CSRF).
  if (gateConfig.auth?.cookies.enabled && !pluginNames.has("csrf")) {
    const msg =
      "gate.auth.cookies.enabled requires the csrf plugin — .plug(csrf({ allowNoHeader: false })) and cors with credentials when cross-origin";
    if (state.bootEnv === "prod") {
      throw new Error(msg);
    }
    console.warn(`[okengine] ${msg}`);
  }

  const authGates = authMaterialization?.authGates ?? [];
  const baseGates = overrides?.gates ?? gateConfig.policies ?? [];
  const elementNeeds = resolveElementNeeds({
    env: state.bootEnv,
    docker: overrides?.docker ?? options.docker,
    config: overrides?.config ?? options.config,
    elements: overrides?.elements ?? options.elements,
    secrets: overrides?.secrets ?? effectiveSecrets,
    vault: withRequiredEnv(overrides?.vault ?? options.vault),
    gates: [...baseGates, ...authGates],
    signals: overrides?.signals ?? effectiveSignals,
    clocks: overrides?.clocks ?? effectiveClocks,
    stores: overrides?.stores ?? effectiveStores,
    channel: overrides?.channel ?? effectiveChannel,
    ai: overrides?.ai ?? effectiveAi,
    runs: overrides?.runs ?? options.runs,
    runsBridge: overrides?.runsBridge ?? options.runsBridge,
    bindings: adopted,
    flows: [...flowsByName.values()],
  });
  const driverIds: string[] = [];
  for (const c of Object.values(caps)) {
    for (const d of c.declares) {
      if (d.startsWith("driver:")) driverIds.push(d.slice("driver:".length));
    }
  }
  const stores = overrides?.stores ?? effectiveStores;
  const available = buildAvailableNeedTokens({
    elements: {
      storeSql: elementNeeds.store || stores.some((s) => s.facet === "sql"),
      storeKv:
        elementNeeds.store ||
        stores.some((s) => s.facet === "kv") ||
        gateConfig.auth?.secondaryStorage.enabled === true,
      storeFiles: elementNeeds.store || stores.some((s) => s.facet === "files"),
      storeIndex: elementNeeds.store || stores.some((s) => s.facet === "index"),
      signal: elementNeeds.signal,
      clock: elementNeeds.clock,
      gate: elementNeeds.gate || baseGates.length > 0 || authGates.length > 0,
      vault: elementNeeds.vault,
      channel: elementNeeds.channel,
      ai: elementNeeds.ai,
    },
    driverIds,
  });
  const pluginSecrets = pluginRegistry.vaultContributions();
  const pluginGates = pluginRegistry.gateContributions();
  const pluginSignals = pluginRegistry.signalContributions();
  const pluginClocks = pluginRegistry.clockContributions();
  const pluginChannelTemplates = pluginRegistry.channelTemplateContributions();
  const pluginChannelCatalogs = pluginRegistry.channelCatalogContributions();
  if (pluginSecrets.length > 0) available.add("vault");
  if (pluginGates.length > 0) available.add("gate");
  if (pluginSignals.length > 0) available.add("signal");
  if (pluginClocks.length > 0) available.add("clock");
  if (pluginChannelTemplates.length > 0 || pluginChannelCatalogs.length > 0) {
    available.add("channel");
  }
  // gate.auth (auto-absorbed auth plugin) satisfies `.needs("auth")`.
  if (gateConfig.auth) available.add("auth");
  assertPluginNeeds(caps, { pluginNames, available });

  const baseSecrets = overrides?.secrets ?? effectiveSecrets;
  const baseSignals = overrides?.signals ?? effectiveSignals;
  const baseClocks = overrides?.clocks ?? effectiveClocks;
  const baseChannel = overrides?.channel ?? effectiveChannel;
  const mergedTemplates = [...(baseChannel?.templates ?? []), ...pluginChannelTemplates];
  const mergedCatalog = mergeTemplateCatalogs(
    catalogFromTemplates(baseChannel?.templates),
    baseChannel?.catalog,
    catalogFromTemplates(pluginChannelTemplates),
    ...pluginChannelCatalogs,
  );

  // Built-in hybrid search — auto-register durable embed CDC flows when the
  // Manifest declares any `.embed()` column (writer flows stay embed-free).
  // Before the boot options, so the signals of their jobs are declared at boot.
  await ensureSearchEmbedFlows(state, overrides?.manifest ?? options.manifest);
  const cdcDecls = adopted.some((b) => b.trigger.kind === "cdc")
    ? (await import("../cdc-feed.ts")).cdcSignalDecls(
        adopted,
        (b) => (b.trigger as CdcTrigger).grants,
      )
    : [];

  const merged: BootOptions = {
    env: state.bootEnv,
    docker: overrides?.docker ?? options.docker,
    config: overrides?.config ?? options.config,
    manifest: overrides?.manifest ?? options.manifest,
    rootDir: overrides?.rootDir ?? options.rootDir,
    elements: overrides?.elements ?? options.elements,
    secrets: [...baseSecrets, ...pluginSecrets],
    vault: withRequiredEnv(overrides?.vault ?? options.vault),
    gates: [...baseGates, ...authGates, ...pluginGates],
    unguardedHttp,
    signals: [...baseSignals, ...pluginSignals, ...cdcDecls],
    signal: overrides?.signal ?? options.signal,
    clocks: [...baseClocks, ...pluginClocks],
    clock: overrides?.clock ?? options.clock,
    stores: overrides?.stores ?? effectiveStores,
    channel: {
      ...(baseChannel ?? {}),
      templates: mergedTemplates,
      ...(mergedCatalog ? { catalog: mergedCatalog } : {}),
      defaultLocale:
        baseChannel?.defaultLocale ?? (overrides?.config ?? options.config)?.i18n?.default ?? "en",
    },
    ai: overrides?.ai ?? effectiveAi,
    runs: overrides?.runs ?? options.runs,
    runsBridge: overrides?.runsBridge ?? options.runsBridge,
    now: overrides?.now ?? options.fx?.now,
    instanceId: overrides?.instanceId ?? processInstanceId,
    instanceStore: overrides?.instanceStore,
    instanceHeartbeatMs: overrides?.instanceHeartbeatMs,
    instanceLeaseMs: overrides?.instanceLeaseMs,
    startScheduler: overrides?.startScheduler ?? options.startScheduler,
    schedulerIntervalMs: overrides?.schedulerIntervalMs ?? options.schedulerIntervalMs,
    journalLeaseMs: overrides?.journalLeaseMs ?? options.journalLeaseMs,
    codeVersion: overrides?.codeVersion ?? options.codeVersion,
    ...(options.cache
      ? {
          cache: {
            ...(options.cache.maxEntries !== undefined
              ? { maxEntries: options.cache.maxEntries }
              : {}),
            ...(options.cache.defaultTtlMs !== undefined
              ? { defaultTtlMs: options.cache.defaultTtlMs }
              : {}),
          },
        }
      : {}),
    bindings: adopted,
    flows: [...flowsByName.values()],
    onCronFire: overrides?.onCronFire ?? ((name) => handleCronFire(state, name)),
    onSignal:
      overrides?.onSignal ??
      (async (name, payload, meta) => {
        await state.app.dispatchSignal(name, payload, meta);
      }),
    onDurableResume:
      overrides?.onDurableResume ??
      (async () => {
        await state.app.resumeDurable();
      }),
    ...(gateConfig.auth?.tenantStore
      ? (loadAppTenant().w(1, gateConfig.auth.tenantStore) as object)
      : {}),
  };
  // Consumers, wakes and the scheduler start after the steps below, not inside
  // bootApplication: no job runs before the app is complete.
  let start: (() => Promise<void>) | undefined;
  let undo: (() => Promise<void>) | undefined;
  const result = await bootApplication(merged, (deferred, undoStart) => {
    start = deferred;
    undo = undoStart;
  });
  state.bootResult = result;
  try {
    await finishBoot(state, overrides, result, merged, cdcDecls);
    await start!();
  } catch (error) {
    await stopApp(state, undo!);
    throw error;
  }
  // Boot-time orphan discovery: resume/schedule any `running` / `sleeping`
  // run left without a live lease by a crashed (or previous) instance.
  // Does not block boot return — readiness stays `orphan_scan` until done.
  if (result.journal && hasJournalLease(result.journal.store)) {
    state.readyState = "orphan_scan";
    void resumeOrphanedDurableRuns(state)
      .catch((err) => {
        console.error("oke: durable orphan scan failed", err);
      })
      .finally(() => {
        if (state.bootResult === result) state.readyState = "ready";
      });
  } else {
    state.readyState = "ready";
  }
  // Prefer the booted clock for access-token expiry checks.
  if (wiredAuth && state.authBinding) {
    const now = result.clock?.now.bind(result.clock) ?? state.authBinding.now;
    state.authBinding = wiredAuth.rebind(now);
  }
  return result;
}

/** What still binds to the booted app once its elements are up. */
async function finishBoot(
  state: AppState,
  overrides: Partial<BootOptions> | undefined,
  result: BootResult,
  merged: BootOptions,
  cdcDecls: NonNullable<BootOptions["signals"]>,
): Promise<void> {
  const { options, adopted, pluginRegistry, gateConfig, effectiveStores } = state;
  if (gateConfig.auth?.tenantStore && result.clock) {
    loadAppTenant().w(2, gateConfig.auth.tenantStore, result.clock.store, merged.clocks ?? []);
  }
  if (gateConfig.auth?.apiKeyStore && result.store) {
    const { bindHostApiKeySqlFromStore } = await import("../../auth/api-key-sql.ts");
    await bindHostApiKeySqlFromStore(result.store, gateConfig.auth.apiKeyStore);
  }
  if (gateConfig.auth?.identities && result.store) {
    const { bindHostIdentitySqlFromStore } = await import("../../auth/identity-sql.ts");
    await bindHostIdentitySqlFromStore(result.store, gateConfig.auth.identities);
  }
  const decisionManifest = overrides?.manifest ?? options.manifest;
  const declaredDecisions = decisionManifest?.ai?.decisions;
  if (declaredDecisions && Object.keys(declaredDecisions).length > 0) {
    const { loadDecisionLockfile, setDecisionDrift } = loadDecisionCertificate();
    const { openDecisionLabelStore } = loadDecisionLabels();
    const { setDeclaredDriftDecisions } = loadDecisionLabelStore();
    const { setDecisionGateAllow } = loadFxDecideModule();
    const root = overrides?.rootDir ?? options.rootDir ?? process.env["OKE_ROOT_DIR"];
    if (!root) {
      throw new Error(
        "oke boot: decisions are declared but rootDir and OKE_ROOT_DIR are unset, so the decision lockfile cannot load.",
      );
    }
    const { resolveDriverId } = await import("../../config/index.ts");
    const { setDecisionTransport } = loadFxDecideModule();
    const decideDriver = resolveDriverId(
      (overrides?.config ?? options.config)?.drivers?.decide,
      merged.env!,
      { test: "mock" },
    );
    setDecisionTransport(decideDriver === "mock" ? "mock" : "live");
    await loadDecisionLockfile(root);
    setDeclaredDriftDecisions(Object.keys(declaredDecisions));
    if (result.journal && result.journal.store.decisions) {
      await openDecisionLabelStore(result.journal.store, setDecisionDrift);
    }
    if (result.gate) setDecisionGateAllow((names, ctx) => result.gate!.allow(names, ctx));
  }
  // otp() provider / app mode capability — fail loud at boot, never silent downgrade.
  if (result.channel) {
    const { assertOtpPluginCapability } = await import("../../auth/otp-capability.ts");
    for (const entry of pluginRegistry.installed) {
      if (entry.plugin.name === "otp") {
        assertOtpPluginCapability(entry.plugin.configSnapshot, result.channel.drivers);
      }
    }
  }
  // `changed()` flows follow the OKModel change feed, so they run for every write.
  // Last: its consumers claim jobs as soon as they subscribe.
  if (cdcDecls.length > 0) {
    const store = result.store;
    const signalRuntime = result.signal;
    if (store === undefined || signalRuntime === undefined) {
      throw new Error("oke boot: changed() flows need a store and a signal runtime to start.");
    }
    const { cdcTargets, startCdcFeed } = await import("../cdc-feed.ts");
    state.cdcFeed = await startCdcFeed({
      targets: cdcTargets(adopted),
      stores: effectiveStores.filter((s): s is SqlStoreDecl => s.facet === "sql"),
      client: (name) => store.systemModel(name, "oke.cdc-feed"),
      engineClient: () => store.engineModel(),
      engineStore: store.engineStore(),
      signal: signalRuntime,
      run: (flow, payload, origin) => handleCdcJob(state, flow, payload, origin),
    });
  }
}

/**
 * Stop a booted app: change feed, live reads, leases, elements. `app.stop()` and
 * a start that fails after the elements are up both come through here.
 *
 * @param state - App state
 * @param undo - Set by a failed start: closes what boot opened and leaves the
 *   caller's runtimes, in place of the lease release and `close()`. Each step
 *   then logs its error and goes on, so it never replaces the start's error
 */
export async function stopApp(state: AppState, undo?: () => Promise<void>): Promise<void> {
  const booted = state.bootResult;
  if (!booted) return;
  const step = async (run: () => unknown): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (!undo) throw error;
      console.error("oke boot: stopping after a failed start failed", error);
    }
  };
  await step(clearJournalHeartbeats);
  await step(() => booted.stopScheduler());
  // The change feed stops before the store and the queue close under it.
  if (state.cdcFeed) {
    const feed = state.cdcFeed;
    state.cdcFeed = undefined;
    await step(() => feed.stop());
  }
  // Open live reads end before the store closes under their watches.
  await step(async () => (await import("../live-read.ts")).closeLiveReads(state.liveLimits));
  if (undo) {
    await step(undo);
  } else {
    // Proactive lease release so survivors need not wait for TTL reclaim.
    await step(() =>
      releaseInstanceLeases({
        bootResult: {
          signal: booted.signal,
          clock: booted.clock,
          journal: booted.journal,
          instances: booted.instances,
        },
        stop: async () => {},
      }),
    );
    await step(() => booted.close());
  }
  state.bootResult = undefined;
  state.readyState = "booting";
}

/**
 * Boot lazily on first execute/fetch unless {@link OkeOptions.autoBoot} is
 * explicitly `false` (legacy pre-boot escape hatch for unit tests).
 * Default is on — security posture and element runtimes are not optional
 * for traffic-serving apps.

/**
 * Boot lazily on first execute/fetch unless {@link OkeOptions.autoBoot} is
 * explicitly `false` (legacy pre-boot escape hatch for unit tests).
 * Default is on — security posture and element runtimes are not optional
 * for traffic-serving apps.
 */
export async function ensureBoot(state: AppState): Promise<BootResult | undefined> {
  const { options } = state;
  if (state.bootResult) return state.bootResult;
  if (options.autoBoot === false) return undefined;
  if (!state.bootPromise) {
    state.bootPromise = doBoot(state);
  }
  return state.bootPromise;
}
