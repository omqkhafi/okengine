/**
 * Decision and decider declarations and their static checks.
 *
 * @module
 */

import { resolveDecider, type DeciderCapabilities } from "../../elements/ai/deciders/presets.ts";
import type { AiDecider, AiDecision, Effects, Flow } from "../../manifest/types.ts";
import {
  stringArg,
  walk,
  type AstNode,
  type CallExpression,
  type Identifier,
} from "../effects-infer.ts";
import type { ProjectScope } from "./types.ts";
import {
  objectProperties,
  propKey,
  objectArg,
  objectProp,
  stringProp,
  boolProp,
  numberProp,
  enclosingConstName,
} from "./ast.ts";

export function assertDecisionPlacement(flowName: string, flow: Flow, scope: ProjectScope): void {
  const names = flow.effects?.decides ?? [];
  if (names.length === 0) return;
  const http = flow.trigger !== undefined && "http" in flow.trigger;
  for (const decisionName of names) {
    const decision = scope.ai.decisions?.[decisionName];
    if (!decision || decision.mode !== "review") continue;
    if (http) {
      throw new Error(
        `ai.decision("${decisionName}") review cannot run in HTTP flow "${flowName}" — a park answers 204. fx.emit a signal and decide in a consumer.`,
      );
    }
    if (flow.durable !== true) {
      throw new Error(
        `ai.decision("${decisionName}"): flow "${flowName}" must set durable: true to review`,
      );
    }
  }
}

function decisionOtherwiseName(node: AstNode | undefined, scope: ProjectScope): string {
  const literal = stringArg(node);
  if (literal) return literal;
  if (node?.type === "Identifier") {
    const name = (node as Identifier).name;
    return scope.gateIds.get(name) ?? name;
  }
  if (node?.type === "CallExpression") {
    const arg = stringArg((node as CallExpression).arguments[0]);
    if (arg) return arg;
  }
  if (node?.type === "MemberExpression") {
    const member = node as AstNode & { property: AstNode; computed?: boolean };
    if (member.property.type === "Identifier" && member.computed !== true) {
      return (member.property as Identifier).name;
    }
  }
  throw new Error("ai.decision: otherwise gate name could not be resolved");
}

function assertDecisionQuestion(
  decisionName: string,
  key: string,
  value: AstNode | undefined,
  program: AstNode,
): void {
  const resolved = resolveDecisionExpr(value, program, decisionName, key);
  if (!resolved || resolved.type !== "CallExpression") {
    throw new Error(
      `ai.decision("${decisionName}"): question "${key}" must be ai.choice, ai.score, or ai.boolean`,
    );
  }
  const callee = (resolved as CallExpression).callee;
  const member = callee as AstNode & { property?: AstNode };
  const fn =
    callee.type === "MemberExpression" && member.property?.type === "Identifier"
      ? (member.property as Identifier).name
      : undefined;
  const args = (resolved as CallExpression).arguments;
  if (fn === "choice") {
    const options = args[1];
    if (!options || options.type !== "ObjectExpression") {
      throw new Error(
        `ai.decision("${decisionName}"): choice "${key}" options must be an object literal`,
      );
    }
    const keys = objectProperties(options)
      .map((prop) => propKey(prop))
      .filter((name): name is string => typeof name === "string");
    if (keys.includes("none_of_these")) {
      throw new Error(`ai.decision("${decisionName}"): choice "${key}" must not set none_of_these`);
    }
  }
  if (fn === "score") {
    resolveScoreLevels(args[1], program, decisionName, key);
  }
}

function resolveDecisionExpr(
  value: AstNode | undefined,
  program: AstNode,
  decisionName: string,
  key: string,
): AstNode | undefined {
  if (!value) return undefined;
  if (value.type !== "Identifier") return value;
  const name = (value as Identifier).name;
  const init = sameFileConstInit(name, program);
  if (!init) {
    throw new Error(
      `ai.decision("${decisionName}"): question "${key}" is "${name}", which is not a same-file const`,
    );
  }
  return init;
}

function resolveScoreLevels(
  levels: AstNode | undefined,
  program: AstNode,
  decisionName: string,
  key: string,
): AstNode {
  const resolved =
    levels?.type === "Identifier"
      ? sameFileConstInit((levels as Identifier).name, program)
      : levels;
  if (!resolved || resolved.type !== "ArrayExpression") {
    const label = levels?.type === "Identifier" ? (levels as Identifier).name : "the levels";
    throw new Error(
      `ai.decision("${decisionName}"): score "${key}" levels (${label}) must be an array literal or a same-file const`,
    );
  }
  return resolved;
}

function sameFileConstInit(name: string, program: AstNode): AstNode | undefined {
  let found: AstNode | undefined;
  walk(program, (node) => {
    if (found || node.type !== "VariableDeclarator") return;
    const decl = node as AstNode & { id?: AstNode; init?: AstNode };
    if (decl.id?.type === "Identifier" && (decl.id as Identifier).name === name) {
      found = decl.init;
    }
  });
  return found;
}

export function collectDecider(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const name = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!name || !opts) return;
  if (scope.ai.deciders?.[name]) return;
  const capabilitiesNode = objectProp(opts, "capabilities");
  let resolved: ReturnType<typeof resolveDecider>;
  try {
    resolved = resolveDecider(name, {
      ...(stringProp(opts, "provider") !== undefined
        ? { provider: stringProp(opts, "provider") }
        : {}),
      ...(stringProp(opts, "driverId") !== undefined
        ? { driverId: stringProp(opts, "driverId") }
        : {}),
      ...(stringProp(opts, "baseUrl") !== undefined
        ? { baseUrl: stringProp(opts, "baseUrl") }
        : {}),
      ...(stringProp(opts, "model") !== undefined ? { model: stringProp(opts, "model") } : {}),
      ...(stringProp(opts, "secret") !== undefined ? { secret: stringProp(opts, "secret") } : {}),
      ...(capabilitiesNode ? { capabilities: capabilitiesFromAst(capabilitiesNode) } : {}),
      ...(stringProp(opts, "region") !== undefined ? { region: stringProp(opts, "region") } : {}),
      ...(boolProp(opts, "zdr") !== undefined ? { zdr: boolProp(opts, "zdr") } : {}),
      ...(numberProp(opts, "timeout") !== undefined
        ? { timeout: numberProp(opts, "timeout") }
        : stringProp(opts, "timeout") !== undefined
          ? { timeout: stringProp(opts, "timeout") }
          : {}),
      ...(numberProp(opts, "concurrency") !== undefined
        ? { concurrency: numberProp(opts, "concurrency") }
        : {}),
    });
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const decider: AiDecider = {
    ...(resolved.provider !== undefined ? { provider: resolved.provider } : {}),
    driverId: resolved.protocol,
    baseUrl: resolved.baseUrl,
    model: resolved.model,
    secret: resolved.secret,
    pinning: resolved.pinning,
    capabilities: { ...resolved.capabilities },
    ...(resolved.region !== undefined
      ? { region: resolved.region, regionStatus: resolved.regionStatus }
      : {}),
    ...(resolved.zdr !== undefined ? { zdr: resolved.zdr, zdrStatus: resolved.zdrStatus } : {}),
    ...(resolved.timeout !== undefined ? { timeout: resolved.timeout } : {}),
    ...(resolved.concurrency !== undefined ? { concurrency: resolved.concurrency } : {}),
  };
  scope.ai.deciders = scope.ai.deciders ?? {};
  scope.ai.deciders[name] = decider;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) scope.bindings.set(bindingName, { kind: "decider", ref: name });
}

function capabilitiesFromAst(node: AstNode): DeciderCapabilities {
  if (node.type !== "ObjectExpression") {
    throw new Error("ai.decider: capabilities must be an object literal");
  }
  const maxChoices = numberProp(node, "maxChoices");
  const minLevels = numberProp(node, "minLevels");
  const maxLevels = numberProp(node, "maxLevels");
  const maxContext = numberProp(node, "maxContext");
  return {
    boolean: boolProp(node, "boolean") === true,
    choice: boolProp(node, "choice") === true,
    score: boolProp(node, "score") === true,
    refusal: boolProp(node, "refusal") === true,
    ...(maxChoices !== undefined ? { maxChoices } : {}),
    ...(minLevels !== undefined ? { minLevels } : {}),
    ...(maxLevels !== undefined ? { maxLevels } : {}),
    ...(maxContext !== undefined ? { maxContext } : {}),
  };
}

function deciderNames(node: AstNode | undefined, scope: ProjectScope, program: AstNode): string[] {
  if (!node) return [];
  if (node.type === "ArrayExpression") {
    const elements = (node as AstNode & { elements?: (AstNode | null)[] }).elements ?? [];
    return elements
      .filter((item): item is AstNode => item !== null)
      .map((item) => {
        const name = oneDeciderName(item, scope, program);
        if (!name) throw new Error("ai.decision: backup entry is not a decider");
        return name;
      });
  }
  const name = oneDeciderName(node, scope, program);
  return name ? [name] : [];
}

function oneDeciderName(node: AstNode, scope: ProjectScope, program: AstNode): string | undefined {
  if (node.type === "Identifier") {
    const binding = scope.bindings.get((node as Identifier).name);
    if (binding?.kind !== "decider") return undefined;
    return binding.ref;
  }
  if (node.type === "CallExpression") {
    const call = node as CallExpression;
    const callee = call.callee as AstNode & { property?: AstNode };
    const prop =
      callee.type === "MemberExpression" && callee.property?.type === "Identifier"
        ? (callee.property as Identifier).name
        : undefined;
    if (prop !== "decider") return undefined;
    collectDecider(call, program, scope);
    return stringArg(call.arguments[0]);
  }
  return undefined;
}

export function collectDecision(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const decisionName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!decisionName || !opts) return;
  if (objectProp(opts, "shadow") !== undefined) {
    throw new Error(`ai.decision("${decisionName}"): shadow is planned`);
  }
  const ask = objectProp(opts, "ask");
  const questionProps = ask?.type === "ObjectExpression" ? objectProperties(ask) : [];
  const questionNames = questionProps
    .map((prop) => propKey(prop))
    .filter((name): name is string => typeof name === "string" && name.length > 0);
  if (questionNames.length === 0) {
    throw new Error(`ai.decision("${decisionName}"): ask is empty`);
  }
  for (const prop of questionProps) {
    const key = propKey(prop);
    if (!key) continue;
    if (key === "meta" || key === "$") {
      throw new Error(`ai.decision("${decisionName}"): question id "${key}" is reserved`);
    }
    assertDecisionQuestion(
      decisionName,
      key,
      (prop as AstNode & { value?: AstNode }).value,
      program,
    );
  }
  if (scope.ai.decisions?.[decisionName]) {
    throw new Error(`ai.decision("${decisionName}"): duplicate decision name`);
  }
  const deciderNode = objectProp(opts, "decider");
  if (!deciderNode) throw new Error(`ai.decision("${decisionName}"): decider is required`);
  const deciderName = oneDeciderName(deciderNode, scope, program);
  if (!deciderName || !scope.ai.deciders?.[deciderName]) {
    throw new Error(`ai.decision("${decisionName}"): decider is not a decider`);
  }
  const otherwiseNode = objectProp(opts, "otherwise");
  if (!otherwiseNode) throw new Error(`ai.decision("${decisionName}"): otherwise is required`);
  const otherwise =
    stringProp(opts, "otherwise") === "abstain"
      ? "abstain"
      : decisionOtherwiseName(otherwiseNode, scope);
  const backup = deciderNames(objectProp(opts, "backup"), scope, program);
  const chain = [deciderName, ...backup];
  for (const id of chain) {
    const row = scope.ai.deciders?.[id];
    if (!row) throw new Error(`ai.decision("${decisionName}"): decider "${id}" is not a decider`);
    assertDecisionCapabilities(decisionName, questionProps, program, row, id);
  }
  const autonomyNode = objectProp(opts, "autonomy");
  let autonomy: AiDecision["autonomy"];
  if (autonomyNode?.type === "ObjectExpression") {
    if (objectProp(autonomyNode, "audit") === undefined) {
      throw new Error(`ai.decision("${decisionName}"): autonomy requires audit`);
    }
    const maxError = numberProp(autonomyNode, "maxError");
    const audit = numberProp(autonomyNode, "audit");
    const risk = numberProp(autonomyNode, "risk");
    if (maxError === undefined || audit === undefined) {
      throw new Error(`ai.decision("${decisionName}"): autonomy requires maxError and audit`);
    }
    autonomy = { maxError, audit, ...(risk !== undefined ? { risk } : {}) };
  }
  const evals = stringProp(opts, "evals");
  const secrets = [
    ...new Set(
      chain
        .map((id) => scope.ai.deciders?.[id]?.secret)
        .filter((secret): secret is string => !!secret),
    ),
  ].sort();
  const decision: AiDecision = {
    mode: otherwise === "abstain" ? "abstain" : "review",
    questions: questionNames,
    decider: deciderName,
    ...(backup.length > 0 ? { backup } : {}),
    otherwise,
    ...(otherwise !== "abstain" ? { review: otherwise } : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
    ...(evals !== undefined ? { evals } : {}),
    ...(autonomy !== undefined ? { autonomy } : {}),
  };
  scope.ai.decisions = scope.ai.decisions ?? {};
  scope.ai.decisions[decisionName] = decision;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, { kind: "decision", ref: decisionName });
  }
}

function assertDecisionCapabilities(
  decisionName: string,
  questionProps: readonly AstNode[],
  program: AstNode,
  row: AiDecider,
  deciderName: string,
): void {
  for (const prop of questionProps) {
    const key = propKey(prop);
    if (!key) continue;
    const value = (prop as AstNode & { value?: AstNode }).value;
    const resolved = resolveDecisionExpr(value, program, decisionName, key);
    const callee =
      resolved?.type === "CallExpression" ? (resolved as CallExpression).callee : undefined;
    const member = callee as (AstNode & { property?: AstNode }) | undefined;
    const fn =
      member?.type === "MemberExpression" && member.property?.type === "Identifier"
        ? (member.property as Identifier).name
        : undefined;
    const caps = row.capabilities;
    if (fn === "choice") {
      if (!caps.choice) {
        throw new Error(
          `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer choice "${key}"`,
        );
      }
      const options = (resolved as CallExpression).arguments[1];
      const count = options?.type === "ObjectExpression" ? objectProperties(options).length : 0;
      if (typeof caps.maxChoices === "number" && count > caps.maxChoices) {
        throw new Error(
          `ai.decision("${decisionName}"): choice "${key}" has ${count} options; decider "${deciderName}" allows ${caps.maxChoices}`,
        );
      }
    }
    if (fn === "score") {
      if (!caps.score) {
        throw new Error(
          `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer score "${key}"`,
        );
      }
      const levels = resolveScoreLevels(
        (resolved as CallExpression).arguments[1],
        program,
        decisionName,
        key,
      );
      const count = ((levels as AstNode & { elements?: unknown[] }).elements ?? []).length;
      if (typeof caps.minLevels === "number" && count < caps.minLevels) {
        throw new Error(
          `ai.decision("${decisionName}"): score "${key}" has ${count} levels; decider "${deciderName}" needs at least ${caps.minLevels}`,
        );
      }
      if (typeof caps.maxLevels === "number" && count > caps.maxLevels) {
        throw new Error(
          `ai.decision("${decisionName}"): score "${key}" has ${count} levels; decider "${deciderName}" allows ${caps.maxLevels}`,
        );
      }
    }
    if (fn === "boolean" && !caps.boolean) {
      throw new Error(
        `ai.decision("${decisionName}"): decider "${deciderName}" cannot answer boolean "${key}"`,
      );
    }
  }
}

export function withDecisionSecrets(effects: Effects, scope: ProjectScope): Effects {
  const names = effects.decides;
  if (!names || names.length === 0) return effects;
  const secrets = new Set(effects.secrets ?? []);
  for (const name of names) {
    for (const secret of scope.ai.decisions?.[name]?.secrets ?? []) secrets.add(secret);
  }
  if (secrets.size === 0) return effects;
  return { ...effects, secrets: [...secrets].sort() };
}
