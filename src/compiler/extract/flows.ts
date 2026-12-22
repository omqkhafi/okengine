/**
 * Second pass: find flows, check their store uses and register them.
 *
 * @module
 */

import {
  hasMutatingEffects,
  idempotencyTtlMs,
  resolveIdempotencyMode,
  ttlOf,
} from "../../kernel/idempotency.ts";
import type { Effects, Flow } from "../../manifest/types.ts";
import {
  effectsMissingFromDeclaration,
  identifierName,
  inferEffects,
  stringArg,
  walk,
  type AstNode,
  type CallExpression,
  type Literal,
} from "../effects-infer.ts";
import type { ModelScanWarning, TrustedUse, UnscopedUse } from "../effects-infer-model.ts";
import {
  trustedCompileMessage,
  unscopedCompileMessage,
  userFacingSurface,
} from "../../kernel/unscoped.ts";
import { isFlowsTreeFile, nameFromFlowFile } from "../flow-path.ts";
import type { SourceFile, ProjectScope } from "./types.ts";
import {
  enclosingConstName,
  lineAt,
  isInterpolatedTemplate,
  objectProp,
  boolProp,
  stringArrayProp,
  numberProp,
  stringProp,
  objectProperties,
  propKey,
} from "./ast.ts";
import { flowOptionsArg } from "./clock.ts";
import {
  parseTrigger,
  isSignalOrClockTrigger,
  unnamedElementFlowName,
  stripTriggerExtras,
  parseHttpTrigger,
} from "./triggers.ts";
import { locationOf } from "./schema-tables.ts";
import { withDecisionSecrets, assertDecisionPlacement } from "./decisions.ts";
import {
  parseEffectsObject,
  schemaProp,
  exposureSchemaProp,
  assertRouteShapePath,
  parseErrors,
  parseSlo,
  parseIdempotencyOption,
  idempotencyRequired,
} from "./flow-options.ts";

export function collectFlows(file: SourceFile, program: AstNode, scope: ProjectScope): void {
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    const callee = identifierName(call.callee);

    if (callee === "on") {
      const triggerNode = call.arguments[0];
      const flowNode = call.arguments[1];
      if (!triggerNode) return;

      // on(http.get(...).live(signal)) — one argument, synthesized stream flow
      if (!flowNode) {
        registerLiveHttpMount(call, triggerNode, file, program, scope);
        return;
      }

      const flowCall = unwrapFlowCall(flowNode);
      if (!flowCall) return;
      const exportName = enclosingConstName(call, program);
      registerFlow({
        flowCall,
        triggerNode,
        file,
        scope,
        exportName,
      });
      return;
    }

    if (callee === "flow" || callee === "call") {
      // Bare flow / call — skip when this call is the second arg of an on().
      if (isOnFlowArgument(call, program)) return;
      const exportName = enclosingConstName(call, program);
      registerFlow({
        flowCall: call,
        triggerNode: undefined,
        file,
        scope,
        exportName,
      });
      return;
    }
  });
}

function isOnFlowArgument(flowCall: CallExpression, program: AstNode): boolean {
  const targetStart = flowCall.start;
  if (targetStart === undefined) return false;
  let found = false;
  walk(program, (node) => {
    if (found) return;
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    if (identifierName(call.callee) !== "on") return;
    const arg = call.arguments[1];
    if (arg && arg.type === "CallExpression" && arg.start === targetStart) {
      found = true;
    }
  });
  return found;
}

function unwrapFlowCall(node: AstNode): CallExpression | undefined {
  if (node.type !== "CallExpression") return undefined;
  const name = identifierName((node as CallExpression).callee);
  if (name === "flow" || name === "call") return node as CallExpression;
  return undefined;
}

/**
 * `unscoped(reason)` in a flow: refused in a user-facing flow (OKE1850) and without a
 * literal reason (OKE1851); otherwise listed on the flow for the Manifest.
 *
 * @param name - Flow id
 * @param flow - The flow as extracted (trigger and plane are read)
 * @param uses - Calls inference found
 * @param scope - Project scope (file sources, for the line numbers)
 * @returns The reason and call site of each call
 * @throws OKE1850 or OKE1851, naming the flow and the call site
 */
function checkUnscopedUses(
  name: string,
  flow: Flow,
  uses: readonly UnscopedUse[],
  scope: ProjectScope,
): { reason: string; source: string }[] {
  const surface = uses.length > 0 ? userFacingSurface(flow) : null;
  const out: { reason: string; source: string }[] = [];
  for (const use of uses) {
    const text = scope.sources.get(use.file);
    const line = use.start !== undefined && text !== undefined ? `:${lineAt(text, use.start)}` : "";
    const source = `${use.file}${line}`;
    const where = `Flow "${name}" (${source})`;
    if (surface !== null) throw new Error(unscopedCompileMessage(1850, where, surface));
    if (use.reason === null) throw new Error(unscopedCompileMessage(1851, where, ""));
    out.push({ reason: use.reason, source });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

/**
 * `trusted(client, reason)` in a flow: it lifts the tenant check on raw SQL, so the rule is
 * the one of `unscoped()`. Refused in a user-facing flow (OKE1852) and without a literal
 * reason (OKE1853); otherwise listed on the flow for the Manifest.
 *
 * @param name - Flow id
 * @param flow - The flow as extracted (trigger and plane are read)
 * @param uses - Calls inference found
 * @param scope - Project scope (file sources, for the line numbers)
 * @returns The reason and call site of each call
 * @throws OKE1852 or OKE1853, naming the flow and the call site
 */
function checkTrustedUses(
  name: string,
  flow: Flow,
  uses: readonly TrustedUse[],
  scope: ProjectScope,
): { reason: string; source: string }[] {
  const surface = uses.length > 0 ? userFacingSurface(flow) : null;
  const out: { reason: string; source: string }[] = [];
  for (const use of uses) {
    const text = scope.sources.get(use.file);
    const line = use.start !== undefined && text !== undefined ? `:${lineAt(text, use.start)}` : "";
    const source = `${use.file}${line}`;
    const where = `Flow "${name}" (${source})`;
    if (surface !== null) throw new Error(trustedCompileMessage(1852, where, surface));
    if (use.reason === null) throw new Error(trustedCompileMessage(1853, where, ""));
    out.push({ reason: use.reason, source });
  }
  return out.sort((a, b) => a.source.localeCompare(b.source));
}

function registerFlow(args: {
  flowCall: CallExpression;
  triggerNode: AstNode | undefined;
  file: SourceFile;
  scope: ProjectScope;
  exportName: string | undefined;
}): void {
  const opts = flowOptionsArg(args.flowCall);
  if (!opts) return;

  // `flow(\`${unit}.list\`)` inside a helper — name is only known at the
  // call site. Do not register as `list` / `create`.
  if (isInterpolatedTemplate(args.flowCall.arguments[0])) return;

  const trigger = args.triggerNode
    ? parseTrigger(args.triggerNode, args.scope, args.file.path)
    : undefined;

  const signalOrClock = isSignalOrClockTrigger(trigger);
  const treeName =
    !signalOrClock || isFlowsTreeFile(args.file.path)
      ? nameFromFlowFile(args.file.path, args.exportName)
      : undefined;

  // Signal / Clock: explicit `flow("name")` or a real `src/flows/<unit>/`
  // tree stamp. A bare `export const` outside that folder is not a name —
  // **OKE1072**, same as `oke()`. HTTP still falls through to exportName.
  const name =
    stringArg(args.flowCall.arguments[0]) ??
    treeName ??
    (signalOrClock ? unnamedElementFlowName(args.triggerNode, args.scope, trigger) : undefined) ??
    args.exportName ??
    `flow_${Object.keys(args.scope.flows).length + 1}`;

  if (args.exportName) {
    args.scope.flowExports.set(args.exportName, name);
    args.scope.bindings.set(args.exportName, { kind: "flow", ref: name });
  }
  args.scope.bindings.set(name, { kind: "flow", ref: name });

  const effectsNode = objectProp(opts, "effects");
  const hasExplicitEffects = effectsNode !== undefined;
  const doNode = objectProp(opts, "do");
  const inferredRaw = doNode
    ? inferEffects({
        doNode,
        bindings: args.scope.bindings,
        hasExplicitEffects,
        flowName: name,
        file: args.file.path,
        resolveCallee: (callee, file) => args.scope.fxIndex.resolve(file, callee),
        resolveFlowRef: (localName, file) => args.scope.fxIndex.flowRef(file, localName),
      })
    : {
        effects: {} as Effects,
        steps: [] as string[],
        usesRaw: false,
        cacheIneligible: false,
        nondeterministic: false,
        readsUserId: false,
        bareIrreversible: [] as ("fetch" | "send")[],
        modelWarnings: [] as ModelScanWarning[],
        unscoped: [] as UnscopedUse[],
        trusted: [] as TrustedUse[],
      };
  for (const warning of inferredRaw.modelWarnings) {
    console.warn(
      `[oke extract] warn: OKE1902 flow "${name}" ${warning.detail}${locationOf(args.file, warning)}. Inference treats it as a read and write of "${warning.store}"; call tables as fx.store(db).<table>.<method>(…) so each call names its table.`,
    );
  }
  const inferred = {
    ...inferredRaw,
    effects: withDecisionSecrets(inferredRaw.effects, args.scope),
  };

  let effects: Effects | undefined;
  if (hasExplicitEffects && effectsNode?.type === "ObjectExpression") {
    effects = parseEffectsObject(effectsNode);
    const missing = effectsMissingFromDeclaration(effects ?? {}, inferred.effects);
    if (missing.length > 0) {
      throw new Error(
        `OKE1900: flow "${name}" declares effects that omit ${missing.join(", ")}. An effects block must include every effect inference can see.`,
      );
    }
  } else if (hasExplicitEffects) {
    effects = parseEffectsObject(effectsNode);
  } else {
    effects = inferred.effects;
  }

  // Spec excerpt includes empty secrets[] when other keys present for create.
  if (
    effects &&
    (effects.reads || effects.writes || effects.emits) &&
    effects.secrets === undefined &&
    !inferred.usesRaw
  ) {
    // Keep secrets omitted unless the excerpt-style empty list is needed —
    // only add empty secrets when emits are present (bookings.create shape).
    if (effects.emits && effects.emits.length > 0) {
      effects = { ...effects, secrets: [] };
    }
  }

  const gates = trigger?.gates;
  const liveFromTrigger = trigger?.live;
  const manifestTrigger = trigger ? stripTriggerExtras(trigger.trigger) : undefined;

  const flow: Flow = {};

  if (manifestTrigger && Object.keys(manifestTrigger).length > 0) {
    flow.trigger = manifestTrigger;
  }
  if (gates && gates.length > 0) flow.gates = gates;

  const inSchema =
    schemaProp(opts, "in", args.scope, args.file.path) ??
    exposureSchemaProp(trigger?.contract, "in", args.scope, args.file.path);
  if (inSchema !== undefined) flow.in = inSchema;
  assertRouteShapePath(
    name,
    flow.trigger,
    objectProp(opts, "in") ?? objectProp(trigger?.contract, "in"),
    args.scope,
    args.file.path,
  );
  const outSchema =
    schemaProp(opts, "out", args.scope, args.file.path) ??
    exposureSchemaProp(trigger?.contract, "out", args.scope, args.file.path);
  if (outSchema !== undefined) flow.out = outSchema;

  const errors =
    parseErrors(objectProp(opts, "errors")) ?? parseErrors(objectProp(trigger?.contract, "errors"));
  if (errors) flow.errors = errors;

  if (effects) flow.effects = effects;

  const line = lineAt(args.file.source, args.flowCall.start ?? 0);
  flow.source = `${args.file.path}:${line}`;

  if (boolProp(opts, "durable")) {
    flow.durable = true;
    const bare = inferred.bareIrreversible[0];
    if (bare !== undefined) {
      throw new Error(
        `OKE1901: durable flow "${name}" calls fx.${bare} outside fx.step. Wrap fx.fetch and fx.send in fx.step.`,
      );
    }
  }
  assertDecisionPlacement(name, flow, args.scope);
  if (typeof liveFromTrigger === "string") {
    flow.live = liveFromTrigger;
  }
  if (boolProp(opts, "breaking") || boolProp(trigger?.contract, "breaking")) flow.breaking = true;

  const slo = parseSlo(objectProp(opts, "slo"));
  if (slo) flow.slo = slo;

  const stepsFromOpts = stringArrayProp(opts, "steps");
  const steps = stepsFromOpts && stepsFromOpts.length > 0 ? stepsFromOpts : inferred.steps;
  if (steps.length > 0) flow.steps = steps;

  if (boolProp(opts, "nondeterministic") || inferred.nondeterministic) {
    flow.nondeterministic = true;
  }

  const cost = objectProp(opts, "cost");
  if (cost) {
    flow.cost = {
      ...(numberProp(cost, "estimatePerCall") !== undefined
        ? { estimatePerCall: numberProp(cost, "estimatePerCall") }
        : {}),
      ...(numberProp(cost, "budget") !== undefined ? { budget: numberProp(cost, "budget") } : {}),
    };
  } else if (inferred.nondeterministic) {
    // Derive budget from the first ask prompt when present.
    const ask = effects?.asks?.[0];
    if (ask) {
      const promptName = ask.split("@")[0]!;
      const promptBudget = args.scope.ai.prompts?.[promptName]?.budget?.maxCostPerCall;
      if (promptBudget !== undefined) {
        flow.cost = {
          estimatePerCall: Number((promptBudget * 0.55).toFixed(3)),
          budget: promptBudget,
        };
      }
    }
  }

  const pii = stringProp(opts, "pii");
  if (pii === "masked" || pii === "allow" || pii === "denied") {
    flow.pii = pii;
  } else if (inferred.nondeterministic) {
    flow.pii = "masked";
  }
  if (boolProp(opts, "allowPii") === true || pii === "allow") {
    flow.allowPii = true;
    flow.pii = "allow";
  }

  const plane = stringProp(opts, "plane");
  if (plane === "user" || plane === "operator") flow.plane = plane;
  const unscopedUses = checkUnscopedUses(name, flow, inferred.unscoped, args.scope);
  if (unscopedUses.length > 0) flow.unscoped = unscopedUses;
  const trustedUses = checkTrustedUses(name, flow, inferred.trusted, args.scope);
  if (trustedUses.length > 0) flow.trusted = trustedUses;
  if (boolProp(opts, "tenantScoped") === false) flow.tenantScoped = false;
  else if (boolProp(opts, "tenantScoped") === true) flow.tenantScoped = true;

  if (inferred.cacheIneligible) {
    flow.cache = false;
  } else {
    const cache = (opts && objectProperties(opts).find((p) => propKey(p) === "cache")) as
      | AstNode
      | undefined;
    if (cache) {
      const val = (cache as AstNode & { value?: AstNode }).value;
      if (val?.type === "Literal") {
        const v = (val as Literal).value;
        if (typeof v === "boolean" || typeof v === "string") flow.cache = v;
      }
    }
  }

  const cacheKeys = stringProp(opts, "cacheKeys");
  if (cacheKeys) {
    flow.cacheKeys = cacheKeys;
  } else if (inferred.readsUserId && effects?.reads?.[0]) {
    flow.cacheKeys = `computed:${effects.reads[0]}/userId`;
  }

  const idempotencyOption = parseIdempotencyOption(opts);
  const httpMethod = manifestTrigger?.http?.method;
  const stream = boolProp(opts, "stream") === true;
  const live = typeof liveFromTrigger === "string";
  const canHonor =
    httpMethod !== "GET" && !stream && !live && (inferred.usesRaw || hasMutatingEffects(effects));
  if (idempotencyRequired(idempotencyOption) && !canHonor) {
    throw new Error(
      `flow "${name}" sets idempotency required, but the header would be ignored (read-only, GET, stream, or live).`,
    );
  }
  const ttl = ttlOf(idempotencyOption);
  if (idempotencyTtlMs(ttl) <= 0) {
    throw new Error(`flow "${name}" has an idempotency ttl that is not a duration ("${ttl}").`);
  }
  flow.idempotency = resolveIdempotencyMode(idempotencyOption, canHonor);
  if (inferred.usesRaw) flow.usesRaw = true;

  putFlow(args.scope, name, flow);
}

/**
 * Synthesize a Manifest flow for one-arg `on(http.get(path).live(signal))`.
 *
 * @param onCall - The outer `on(…)` call
 * @param triggerNode - HTTP trigger expression
 * @param file - Source file
 * @param program - Program root (for export-name lookup)
 * @param scope - Project scope
 * @returns True when a live HTTP exposure was registered
 */
function registerLiveHttpMount(
  onCall: CallExpression,
  triggerNode: AstNode,
  file: SourceFile,
  program: AstNode,
  scope: ProjectScope,
): boolean {
  const parsed = parseHttpTrigger(triggerNode, scope, file.path);
  if (typeof parsed?.live !== "string" || parsed.trigger.http === undefined) {
    return false;
  }
  const exportName = enclosingConstName(onCall, program);
  const name =
    nameFromFlowFile(file.path, exportName) ??
    exportName ??
    `flow_${Object.keys(scope.flows).length + 1}`;
  if (exportName) {
    scope.flowExports.set(exportName, name);
    scope.bindings.set(exportName, { kind: "flow", ref: name });
  }
  scope.bindings.set(name, { kind: "flow", ref: name });
  const line = lineAt(file.source, onCall.start ?? 0);
  const flow: Flow = {
    trigger: { http: parsed.trigger.http },
    live: parsed.live,
    effects: { reads: [`signal:${parsed.live}`] },
    source: `${file.path}:${line}`,
  };
  if (parsed.gates && parsed.gates.length > 0) flow.gates = parsed.gates;
  putFlow(scope, name, flow);
  return true;
}

/**
 * Record a Flow into the extract scope, failing on a duplicate Manifest key.
 *
 * @param scope - Project scope
 * @param name - Manifest flow id
 * @param flow - Flow entry
 */
function putFlow(scope: ProjectScope, name: string, flow: Flow): void {
  if (scope.flows[name]) {
    throw new Error(
      `extract: duplicate flow name "${name}". Give at least one Flow an explicit flow("…") or a distinct tree export.`,
    );
  }
  scope.flows[name] = flow;
}

/**
 * Refuse two different Flow names bound to the same `signal.once`.
 *
 * Horizontal replicas of one Flow are a single `on()` in source — this only
 * fires when the Manifest itself lists two or more Flow names on that signal.
 * `signal.broadcast` / `signal.live` bindings are unrestricted.
 *
 * @param scope - Project scope after flow collection
 */
export function assertOnceSignalSingleFlow(scope: ProjectScope): void {
  const once = new Map<string, string>();
  for (const [name, flow] of Object.entries(scope.flows)) {
    const s = flow.trigger?.signal;
    if (!s || scope.signals[s]?.delivery !== "once") continue;
    const prev = once.get(s);
    if (prev) {
      throw new Error(
        `OKE1071: once signal "${s}" bound to ${prev}, ${name}. Use signal.broadcast.`,
      );
    }
    once.set(s, name);
  }
}
