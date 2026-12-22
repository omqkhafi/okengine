/**
 * Binding registration: decl merging, HTTP / MCP / signal binding checks, unit draining.
 *
 * @module
 */

import type { CompiledRoute } from "../../compiler/aot.ts";
import { accumulateAdoptArgs, type RuntimeRouteMap } from "../adopt-routes.ts";
import { liveExposureKey, liveGatesKey, liveMatchKeyFromPath } from "../live-http.ts";
import type { BootOptions } from "../boot.ts";
import type { AnyFlowDef } from "../flow.ts";
import { throwOke, OkeError } from "../errors.ts";
import { FLOW_UNNAMED } from "../errors-flow-name.ts";
import { ONCE_SIGNAL_MULTI_FLOW } from "../errors-once-signal.ts";
import type { FlowUnitBag } from "../flow-units.ts";
import type { Binding } from "../on.ts";
import { isPendingHttpPath } from "../http-path-pending.ts";
import type { SignalAsTrigger } from "../triggers.ts";
import { compileHttpBinding } from "./compile-http.ts";

/**
 * Concat two decl lists, skipping registry entries already present by
 * reference (the same call-site object explicitly re-passed).
 *
 * @param explicit - Hand-passed decls (kept in order, always wins position)
 * @param fromRegistry - Auto-drained decls to append
 */
export function mergeUnique<T>(
  explicit: readonly T[] | undefined,
  fromRegistry: readonly T[],
): T[] {
  const out: T[] = [...(explicit ?? [])];
  for (const item of fromRegistry) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/**
 * Merge explicit `oke({ ai })` with auto-drained AI decls. Returns
 * `undefined` when neither side contributes — a defined empty object would
 * flip {@link resolveElementNeeds}'s `ai` flag for every app.
 *
 * @param explicit - Hand-passed AI boot options
 * @param fromRegistry - Models / prompts / embeds / agents from declare registries
 */
export function mergeAiOptions(
  explicit: BootOptions["ai"] | undefined,
  fromRegistry: {
    readonly models: NonNullable<BootOptions["ai"]>["models"];
    readonly prompts: NonNullable<BootOptions["ai"]>["prompts"];
    readonly embeds: NonNullable<BootOptions["ai"]>["embeds"];
    readonly agents: NonNullable<BootOptions["ai"]>["agents"];
    readonly mcpServers: NonNullable<BootOptions["ai"]>["mcpServers"];
  },
): BootOptions["ai"] | undefined {
  const models = mergeUnique(explicit?.models, fromRegistry.models ?? []);
  const prompts = mergeUnique(explicit?.prompts, fromRegistry.prompts ?? []);
  const embeds = mergeUnique(explicit?.embeds, fromRegistry.embeds ?? []);
  const agents = mergeUnique(explicit?.agents, fromRegistry.agents ?? []);
  const mcpServers = mergeUnique(explicit?.mcpServers, fromRegistry.mcpServers ?? []);
  if (
    explicit === undefined &&
    models.length === 0 &&
    prompts.length === 0 &&
    embeds.length === 0 &&
    agents.length === 0 &&
    mcpServers.length === 0
  ) {
    return undefined;
  }
  return {
    ...(explicit ?? {}),
    ...(models.length > 0 ? { models } : {}),
    ...(prompts.length > 0 ? { prompts } : {}),
    ...(embeds.length > 0 ? { embeds } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
  };
}

/**
 * Refuse an unresolved path sentinel or a nameless HTTP flow.
 *
 * @param binding - HTTP binding
 */
export function assertHttpBindingReady(binding: Binding): void {
  const trigger = binding.trigger;
  if (trigger.kind !== "http") return;
  if (isPendingHttpPath(trigger.path)) {
    throwOke("HTTP_PATH_UNRESOLVED", {
      flow: binding.flow.name || "(unnamed)",
      method: trigger.method,
    });
  }
  if (!binding.flow.name || binding.flow.name.startsWith("flow_")) {
    throwOke("HTTP_FLOW_UNNAMED", {
      method: trigger.method,
      path: trigger.path,
    });
  }
}

/**
 * Refuse a nameless Signal / Clock consumer — same posture as {@link assertHttpBindingReady}.
 *
 * @param binding - Adopted binding
 */
export function assertElementFlowNamed(binding: Binding): void {
  const trigger = binding.trigger;
  if (trigger.kind !== "signal" && trigger.kind !== "clock" && trigger.kind !== "every") {
    return;
  }
  if (binding.flow.name && !binding.flow.name.startsWith("flow_")) return;
  const kind = trigger.kind === "signal" ? "signal" : "clock";
  const triggerName = trigger.kind === "every" ? trigger.interval : trigger.name;
  throw new OkeError(FLOW_UNNAMED, { kind, trigger: triggerName });
}

/**
 * Register one HTTP binding: unique method+path, unique live exposure key.
 *
 * @param binding - HTTP binding
 * @param seenHttpRoutes - `METHOD path` keys
 * @param seenLiveExposures - `(signal, gates, match)` keys
 * @param smart - Router
 * @param compiled - Compiled route map
 * @param aot - AoT compile flag
 */
export function registerHttpRoute(
  binding: Binding,
  seenHttpRoutes: Set<string>,
  seenLiveExposures: Map<string, string>,
  smart: { add(method: string, path: string, value: Binding): void },
  compiled: WeakMap<Binding, CompiledRoute>,
  aot: boolean,
  maxRequestBodySize?: number,
): void {
  const trigger = binding.trigger;
  if (trigger.kind !== "http") return;
  const routeKey = `${trigger.method} ${trigger.path}`;
  if (seenHttpRoutes.has(routeKey)) {
    throwOke("HTTP_ROUTE_DUPLICATE", {
      method: trigger.method,
      path: trigger.path,
      flow: binding.flow.name || "(unnamed)",
    });
  }
  seenHttpRoutes.add(routeKey);
  if (trigger.liveSignal !== undefined) {
    const matchKey = binding.flow.liveCustomMatch
      ? `custom:${binding.flow.name}`
      : liveMatchKeyFromPath(trigger.path);
    const exposure = liveExposureKey(
      trigger.liveSignal.name,
      liveGatesKey(trigger.gates),
      matchKey,
    );
    if (seenLiveExposures.has(exposure)) {
      throwOke("LIVE_EXPOSURE_DUPLICATE", {
        signal: trigger.liveSignal.name,
        gates: liveGatesKey(trigger.gates) || "(none)",
        match: matchKey || "(firehose)",
      });
    }
    seenLiveExposures.set(exposure, binding.flow.name);
  }
  smart.add(trigger.method, trigger.path, binding);
  compiled.set(binding, compileHttpBinding(binding, aot, maxRequestBodySize));
}

/**
 * Register one MCP tool binding: unique tool name, indexed for dispatch lookup.
 *
 * Only gated exposures are indexed — bare `mcp.tool(name)` bindings remain
 * unlisted (deny-by-default) and are rejected at boot by gate posture audit.
 *
 * @param binding - MCP tool binding
 * @param seenMcpTools - Tool names already registered
 * @param mcpToolsByName - Tool name → binding index for dispatch
 */
export function registerMcpTool(
  binding: Binding,
  seenMcpTools: Set<string>,
  mcpToolsByName: Map<string, Binding>,
): void {
  const trigger = binding.trigger;
  if (trigger.kind !== "mcp") return;
  if (seenMcpTools.has(trigger.name)) {
    throwOke("MCP_TOOL_DUPLICATE", {
      tool: trigger.name,
      flow: binding.flow.name || "(unnamed)",
    });
  }
  seenMcpTools.add(trigger.name);
  if (trigger.gates.length > 0) {
    mcpToolsByName.set(trigger.name, binding);
  }
}

/**
 * Delivery physics for a signal-as-trigger binding.
 *
 * Prefers the original handle (`on(signal.once(…), flow)`), then the
 * declared `signal()` registry. Unknown delivery is not treated as `once`.
 *
 * @param trigger - Signal trigger
 * @param deliveryByName - Declared signal name → delivery
 */
export function signalTriggerDelivery(
  trigger: SignalAsTrigger,
  deliveryByName: ReadonlyMap<string, string>,
): string | undefined {
  const handle = trigger.signal;
  if (handle && typeof handle === "object" && "delivery" in handle) {
    const d = (handle as { delivery?: unknown }).delivery;
    if (typeof d === "string") return d;
  }
  return deliveryByName.get(trigger.name);
}

/**
 * Register one signal-as-trigger binding: a `signal.once` name may bind
 * exactly one Flow definition in this Manifest.
 *
 * Horizontal replicas of the same Flow are one `on()` in source — this only
 * fires when two different Flow names share the once-signal.
 *
 * @param binding - Adopted binding
 * @param onceBySignal - once-signal name → first Flow name
 * @param deliveryByName - declared signal name → delivery
 */
export function registerOnceSignalBinding(
  binding: Binding,
  onceBySignal: Map<string, string>,
  deliveryByName: ReadonlyMap<string, string>,
): void {
  const trigger = binding.trigger;
  if (trigger.kind !== "signal") return;
  if (signalTriggerDelivery(trigger, deliveryByName) !== "once") return;
  const flowName = binding.flow.name || "(unnamed)";
  const existing = onceBySignal.get(trigger.name);
  if (existing !== undefined && existing !== flowName) {
    const flows = [existing, flowName].sort();
    throw new OkeError(ONCE_SIGNAL_MULTI_FLOW, {
      signal: trigger.name,
      flows: flows.map((n) => `"${n}"`).join(", "),
    });
  }
  if (existing === undefined) onceBySignal.set(trigger.name, flowName);
}

/**
 * Fold `src/flows/index.ts` units into `$routes` and `flowsByName`.
 *
 * @param units - Drained {@link registerFlowUnits} bag
 * @param routes - Runtime `$routes`
 * @param registerFlow - App flow index
 */
export function drainGeneratedUnits(
  units: Record<string, FlowUnitBag>,
  routes: RuntimeRouteMap,
  registerFlow: (flowDef: AnyFlowDef) => void,
): void {
  if (Object.keys(units).length === 0) return;
  const flows = accumulateAdoptArgs([units], routes);
  for (const flowDef of flows) {
    registerFlow(flowDef);
  }
}
