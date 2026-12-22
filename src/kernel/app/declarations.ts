/**
 * Drain the module-evaluation registries and merge them with explicit `oke()` options.
 *
 * @module
 */

import type { BootOptions } from "../boot.ts";
import {
  resolveGateConfig,
  type GateOptions,
  type ResolvedGateConfig,
} from "../../elements/gate/config.ts";
import { applyClockTimezoneDefaults } from "../../elements/clock/declare.ts";
import { catalogFromTemplates, mergeTemplateCatalogs } from "../../elements/channel/declare.ts";
import {
  aiAgentRegistry,
  aiEmbedRegistry,
  aiMcpServerRegistry,
  aiModelRegistry,
  aiPromptRegistry,
  channelTemplateRegistry,
  clockRegistry,
  gateRegistry,
  requiredEnvRegistry,
  secretRegistry,
  signalRegistry,
  storeRegistry,
} from "../element-registries.ts";
import type { OkeOptions } from "./types.ts";
import { mergeUnique, mergeAiOptions } from "./register.ts";

/**
 * Resolve the effective element declarations for one `oke()` call.
 *
 * @param options - `oke()` options
 * @param registry - Registry mode
 */
export function resolveDeclarations(
  options: OkeOptions,
  registry: NonNullable<OkeOptions["registry"]>,
) {
  // silently ignored — deduped by reference so an explicitly-passed decl
  // that is also in the registry is not doubled.
  const registrySnapshot =
    registry === "ignore"
      ? {
          stores: [],
          secrets: [],
          requiredEnv: [],
          signals: [],
          clocks: [],
          gates: [],
          channelTemplates: [],
          aiModels: [],
          aiPrompts: [],
          aiEmbeds: [],
          aiAgents: [],
          aiMcpServers: [],
        }
      : {
          stores: storeRegistry.slice(),
          secrets: secretRegistry.slice(),
          requiredEnv: requiredEnvRegistry.slice(),
          signals: signalRegistry.slice(),
          clocks: clockRegistry.slice(),
          gates: gateRegistry.slice(),
          channelTemplates: channelTemplateRegistry.slice(),
          aiModels: aiModelRegistry.slice(),
          aiPrompts: aiPromptRegistry.slice(),
          aiEmbeds: aiEmbedRegistry.slice(),
          aiAgents: aiAgentRegistry.slice(),
          aiMcpServers: aiMcpServerRegistry.slice(),
        };
  if (registry === "consume") {
    storeRegistry.length = 0;
    secretRegistry.length = 0;
    requiredEnvRegistry.length = 0;
    signalRegistry.length = 0;
    clockRegistry.length = 0;
    gateRegistry.length = 0;
    channelTemplateRegistry.length = 0;
    aiModelRegistry.length = 0;
    aiPromptRegistry.length = 0;
    aiEmbedRegistry.length = 0;
    aiAgentRegistry.length = 0;
    aiMcpServerRegistry.length = 0;
  }
  const effectiveStores = mergeUnique(options.stores, registrySnapshot.stores);
  const effectiveSecrets = mergeUnique(options.secrets, registrySnapshot.secrets);
  const effectiveSignals = mergeUnique(options.signals, registrySnapshot.signals);
  const mergedClocks = mergeUnique(options.clocks, registrySnapshot.clocks);
  // Apply oke({ clock: { timezone } }) now; leave defaulted clocks intact when
  // unset so bindClock can still honor defineConfig({ clock: { timezone } }).
  const effectiveClocks = options.clock?.timezone
    ? applyClockTimezoneDefaults(mergedClocks, options.clock.timezone)
    : mergedClocks;
  const effectivePolicies = mergeUnique(options.gate?.policies, registrySnapshot.gates);
  /**
   * Fold registered `vault.env.required` names into the vault boot options so
   * boot reports missing env vars in the same gap list as missing secrets.
   *
   * @param base - Vault options from `oke({ vault })` / a boot override
   */
  const withRequiredEnv = (base: BootOptions["vault"]): BootOptions["vault"] => {
    const names = [...new Set([...(base?.requiredEnv ?? []), ...registrySnapshot.requiredEnv])];
    if (names.length === 0) return base;
    return { ...(base ?? {}), requiredEnv: names };
  };
  // Stay `undefined` (never a defined-but-empty object) when neither an
  // explicit `options.channel` nor a registered template exists — a defined
  // object here would flip `resolveElementNeeds`'s `channel` need to `true`
  // for every app, whether or not it uses channel at all.
  const channelTemplates = mergeUnique(
    options.channel?.templates,
    registrySnapshot.channelTemplates,
  );
  const channelCatalog = mergeTemplateCatalogs(
    catalogFromTemplates(channelTemplates),
    options.channel?.catalog,
  );
  const effectiveChannel: BootOptions["channel"] =
    options.channel === undefined && registrySnapshot.channelTemplates.length === 0
      ? undefined
      : {
          ...(options.channel ?? {}),
          templates: channelTemplates,
          ...(channelCatalog ? { catalog: channelCatalog } : {}),
        };
  // Same undefined-when-empty rule for AI — a bare `{}` would force the AI
  // runtime open even when the app never declared models / prompts.
  const effectiveAi = mergeAiOptions(options.ai, {
    models: registrySnapshot.aiModels,
    prompts: registrySnapshot.aiPrompts,
    embeds: registrySnapshot.aiEmbeds,
    agents: registrySnapshot.aiAgents,
    mcpServers: registrySnapshot.aiMcpServers,
  });

  // Resolve Gate bag early so auth HTTP Bindings join `adopted` + the router
  // before posture audit (same ensureBoot → doBoot path — never a side channel).
  const mergedGate: GateOptions | undefined =
    effectivePolicies.length > 0 ? { ...options.gate, policies: effectivePolicies } : options.gate;
  const gateConfig: ResolvedGateConfig = resolveGateConfig({
    gate: mergedGate,
    env: options.env,
  });

  /** Retained for test harness / boot merges (includes auto-drained decls). */
  const $options: OkeOptions = {
    ...options,
    ...(effectiveAi !== undefined ? { ai: effectiveAi } : {}),
    ...(effectiveChannel !== undefined ? { channel: effectiveChannel } : {}),
    ...(effectiveStores.length > 0 ? { stores: effectiveStores } : {}),
    ...(effectiveSecrets.length > 0 ? { secrets: effectiveSecrets } : {}),
    ...(effectiveSignals.length > 0 ? { signals: effectiveSignals } : {}),
    ...(effectiveClocks.length > 0 ? { clocks: effectiveClocks } : {}),
    ...(mergedGate !== undefined ? { gate: mergedGate } : {}),
  };

  return {
    effectiveStores,
    effectiveSecrets,
    effectiveSignals,
    effectiveClocks,
    effectiveChannel,
    effectiveAi,
    gateConfig,
    withRequiredEnv,
    $options,
  };
}
