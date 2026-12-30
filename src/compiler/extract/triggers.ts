/**
 * Parsing trigger expressions: signal, clock, HTTP, CDC and MCP.
 *
 * @module
 */

import type { Trigger } from "../../manifest/types.ts";
import {
  identifierName,
  stringArg,
  type AstNode,
  type CallExpression,
  type Identifier,
} from "../effects-infer.ts";
import { pathFromFlowFile } from "../flow-path.ts";
import type { ProjectScope } from "./types.ts";
import { SIGNAL_HELPER_PROPS, CLOCK_HELPER_PROPS } from "./clock.ts";
import {
  objectArg,
  stringProp,
  flattenMemberCallChain,
  gateNamesFromArg,
  stringArrayProp,
} from "./ast.ts";
import { isBoundaryContractObject, resolveConst } from "./flow-options.ts";

interface ParsedTrigger {
  trigger: Trigger;
  gates?: string[];
  /** Live signal name from `.live(signal)` / `http.live(signal)`. */
  live?: string;
  /** Invoke contract bag authored on `http.*` / `mcp.tool`. */
  contract?: AstNode;
}

/**
 * True when the parsed trigger is a Signal or Clock (cron / every).
 *
 * @param parsed - Parsed `on()` trigger
 */
export function isSignalOrClockTrigger(parsed: ParsedTrigger | undefined): boolean {
  const t = parsed?.trigger;
  return Boolean(t && (t.signal || t.cron || t.every));
}

/**
 * Stable Signal / Clock name on `on()`'s first argument, when one exists.
 * HTTP has no inherent name of this kind — returns undefined.
 *
 * Used only for **OKE1072** diagnostics — never as a Flow name.
 *
 * @param node - Trigger AST
 * @param scope - Project scope
 */
function elementTriggerName(node: AstNode | undefined, scope: ProjectScope): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") {
    const id = (node as Identifier).name;
    const binding = scope.bindings.get(id);
    if (binding?.kind === "signal" || binding?.kind === "clock") return binding.ref;
    if (scope.signals[id] || scope.clocks[id]) return id;
    return undefined;
  }
  if (node.type !== "CallExpression") return undefined;
  const call = node as CallExpression;
  const callee = call.callee;
  if (identifierName(callee) === "clock") {
    return stringArg(call.arguments[0]);
  }
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const obj = identifierName(member.object);
  const prop = identifierName(member.property);
  if (!obj || !prop) return undefined;
  if (obj === "signal" && SIGNAL_HELPER_PROPS.has(prop)) {
    return stringArg(call.arguments[0]);
  }
  if (obj === "clock" && CLOCK_HELPER_PROPS.has(prop)) {
    return stringArg(call.arguments[0]);
  }
  return undefined;
}

/**
 * Fail loud when a Signal / Clock consumer has no explicit or tree-derived name.
 * HTTP still falls through to the generic `flow_*` placeholder (OKE1045 at boot).
 *
 * @param triggerNode - Trigger AST
 * @param scope - Project scope
 * @param parsed - Parsed trigger
 * @returns Never for Signal / Clock; `undefined` otherwise
 */
export function unnamedElementFlowName(
  triggerNode: AstNode | undefined,
  scope: ProjectScope,
  parsed: ParsedTrigger | undefined,
): undefined {
  if (!isSignalOrClockTrigger(parsed)) return undefined;
  const triggerName = elementTriggerName(triggerNode, scope);
  const kind = parsed?.trigger?.signal ? "signal" : "clock";
  const target = triggerName ? `${kind} "${triggerName}"` : kind;
  throw new Error(
    `OKE1072: nameless flow({ do }) bound to ${target}. Use flow("unit.export", { do }) or export it from a src/flows/<unit>/ file so the tree can stamp unit.export.`,
  );
}

/**
 * Inline `signal.once(…)` / `clock.every(…)` as `on()`'s first argument.
 *
 * @param call - Call expression
 * @param scope - Project scope
 */
function parseInlineSignalOrClockTrigger(
  call: CallExpression,
  scope: ProjectScope,
): ParsedTrigger | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const obj = identifierName(member.object);
  const prop = identifierName(member.property);
  if (!obj || !prop) return undefined;
  if (obj === "signal" && SIGNAL_HELPER_PROPS.has(prop)) {
    const signalName = stringArg(call.arguments[0]);
    if (signalName) return { trigger: { signal: signalName } };
    return undefined;
  }
  if (obj === "clock" && CLOCK_HELPER_PROPS.has(prop)) {
    const clockName = stringArg(call.arguments[0]);
    if (!clockName) return undefined;
    const clockDef = scope.clocks[clockName];
    if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
    if (clockDef?.every) return { trigger: { every: clockDef.every } };
    return { trigger: { cron: clockName } };
  }
  return undefined;
}

export function parseTrigger(
  node: AstNode,
  scope: ProjectScope,
  filePath?: string,
): ParsedTrigger | undefined {
  if (node.type === "CallExpression") {
    const call = node as CallExpression;
    const name = identifierName(call.callee);
    if (name === "clock") {
      const clockName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      const cron = stringProp(opts, "cron");
      const every = stringProp(opts, "every");
      if (cron) return { trigger: { cron } };
      if (every) return { trigger: { every } };
      if (clockName) {
        const clockDef = scope.clocks[clockName];
        if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
        if (clockDef?.every) return { trigger: { every: clockDef.every } };
        return { trigger: { cron: clockName } };
      }
    }
    if (name === "internal") {
      return { trigger: {} };
    }

    // mcp.tool("bookings.create").gate(...) / mcp.tool(name)
    const mcpTool = parseMcpTrigger(call, scope);
    if (mcpTool) return mcpTool;

    // http.post("/x").gate(...) / http.get("/x").live(signal) / http.live(signal)
    const http = parseHttpTrigger(call, scope, filePath);
    if (http) return http;

    // db.table(orders).changed(...) / <storeName>.table(orders).changed(...)
    const cdc = parseCdcTrigger(call, scope, filePath);
    if (cdc) return { trigger: { cdc } };

    const inline = parseInlineSignalOrClockTrigger(call, scope);
    if (inline) return inline;
  }

  if (node.type === "MemberExpression") {
    const http = parseHttpTrigger(node, scope, filePath);
    if (http) return http;
    const mcp = parseMcpTrigger(node, scope);
    if (mcp) return mcp;
  }

  if (node.type === "Identifier") {
    const id = (node as Identifier).name;
    if (id === "internal") return { trigger: {} };
    const binding = scope.bindings.get(id);
    if (binding?.kind === "clock") {
      const clockDef = scope.clocks[binding.ref];
      if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
      if (clockDef?.every) return { trigger: { every: clockDef.every } };
      return { trigger: { cron: binding.ref } };
    }
    if (scope.clocks[id]) {
      const clockDef = scope.clocks[id];
      if (clockDef?.cron) return { trigger: { cron: clockDef.cron } };
      if (clockDef?.every) return { trigger: { every: clockDef.every } };
      return { trigger: { cron: id } };
    }
    if (binding?.kind === "signal") {
      return { trigger: { signal: binding.ref } };
    }
    if (scope.signals[id]) return { trigger: { signal: id } };
    return { trigger: { signal: id } };
  }

  return undefined;
}

function resolveSignalName(node: AstNode | undefined, scope: ProjectScope): string | undefined {
  const lit = stringArg(node);
  if (lit) return lit;
  const id = identifierName(node);
  if (!id) return undefined;
  const binding = scope.bindings.get(id);
  if (binding?.kind === "signal") return binding.ref;
  if (scope.signals[id]) return id;
  return id;
}

export function parseHttpTrigger(
  leaf: AstNode,
  scope: ProjectScope,
  filePath?: string,
): ParsedTrigger | undefined {
  // Walk: http.METHOD(path).gate(...).live(signal) / http.live(signal) / .public()
  const chain = flattenMemberCallChain(leaf);
  let method: string | undefined;
  let path: string | undefined;
  let live: string | undefined;
  let contract: AstNode | undefined;
  const gateNames: string[] = [];

  for (const node of chain) {
    if (node.type === "CallExpression") {
      const c = node as CallExpression;
      const callee = c.callee;
      if (callee.type !== "MemberExpression") continue;
      const member = callee as AstNode & { object: AstNode; property: AstNode };
      const prop = identifierName(member.property);
      const obj = member.object;

      if (obj.type === "Identifier" && (obj as Identifier).name === "http" && prop) {
        if (prop === "live") {
          method = "GET";
          const signalName = resolveSignalName(c.arguments[0], scope);
          if (signalName) {
            live = signalName;
            // Keep any explicit GET path chained so far (e.g.
            // `http.get("/tasks/live").live(feed)`); only synthesize the
            // firehose path for the bare `http.live(signal)` form.
            if (path === undefined) {
              path = `/_oke/live/${encodeURIComponent(signalName)}`;
            }
          }
          continue;
        }
        method = prop.toUpperCase();
        const pathArg = c.arguments[0];
        const contractArg = c.arguments[1];
        if (stringArg(pathArg) !== undefined) {
          path = stringArg(pathArg);
          if (isBoundaryContractObject(contractArg)) contract = contractArg;
        } else if (isBoundaryContractObject(pathArg)) {
          contract = pathArg;
        }
        continue;
      }

      if (prop === "gate") {
        for (const arg of c.arguments) {
          gateNames.push(...gateNamesFromArg(arg, scope));
        }
        continue;
      }

      if (prop === "public") gateNames.push("public");
      if (prop === "live") {
        const signalName = resolveSignalName(c.arguments[0], scope);
        if (signalName) live = signalName;
      }
    }
  }

  if (!method) return undefined;
  if (!path) {
    path = filePath ? pathFromFlowFile(filePath) : undefined;
  }
  if (!path) return undefined;

  const httpMethods = [
    "GET",
    "POST",
    "PUT",
    "PATCH",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "QUERY",
  ] as const;
  if (!(httpMethods as readonly string[]).includes(method)) return undefined;

  return {
    trigger: {
      http: {
        method: method as (typeof httpMethods)[number],
        path,
      },
    },
    gates: gateNames.length > 0 ? gateNames : undefined,
    ...(live !== undefined ? { live } : {}),
    ...(contract !== undefined ? { contract } : {}),
  };
}

/** The name a table was declared with: `const appUser = table("users", …)` is `users`. */
function declaredTableName(name: string, scope: ProjectScope | undefined, filePath = ""): string {
  const init = scope === undefined ? undefined : resolveConst(scope, name, filePath)?.node;
  if (init?.type !== "CallExpression") return name;
  const call = init as CallExpression;
  if (identifierName(call.callee) !== "table") return name;
  return stringArg(call.arguments[0]) ?? name;
}

function parseCdcTrigger(
  call: CallExpression,
  scope?: ProjectScope,
  filePath?: string,
): Trigger["cdc"] | undefined {
  // *.changed() or *.changed({ grants })
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  if (identifierName(member.property) !== "changed") return undefined;

  // `changed({ grants })`
  const grants = stringArrayProp(call.arguments[0], "grants");
  // object is db.table(orders) or <storeName>.table(orders)
  const obj = member.object;
  if (obj.type === "CallExpression") {
    const inner = obj as CallExpression;
    const innerCallee = inner.callee;
    if (
      innerCallee.type === "MemberExpression" &&
      identifierName((innerCallee as AstNode & { property: AstNode }).property) === "table"
    ) {
      const argId = identifierName(inner.arguments[0]);
      const tableName =
        stringArg(inner.arguments[0]) ??
        (argId ? declaredTableName(argId, scope, filePath) : undefined);
      if (!tableName) return undefined;
      return {
        table: tableName,
        ...(grants !== undefined ? { grants } : {}),
      };
    }
  }
  return undefined;
}

export function stripTriggerExtras(trigger: Trigger): Trigger {
  return trigger;
}

/**
 * `mcp.tool("name").gate(...)` — per-flow MCP tool opt-in. The Manifest
 * records `trigger.mcp: { name }` plus any chained gates; absence of the
 * trigger means the flow is not an MCP tool.
 */
function parseMcpTrigger(leaf: AstNode, scope: ProjectScope): ParsedTrigger | undefined {
  const chain = flattenMemberCallChain(leaf);
  let toolName: string | undefined;
  let contract: AstNode | undefined;
  const gateNames: string[] = [];

  for (const node of chain) {
    if (node.type !== "CallExpression") continue;
    const c = node as CallExpression;
    const callee = c.callee;
    if (callee.type !== "MemberExpression") continue;
    const member = callee as AstNode & { object: AstNode; property: AstNode };
    const prop = identifierName(member.property);
    if (
      prop === "tool" &&
      member.object.type === "Identifier" &&
      (member.object as Identifier).name === "mcp"
    ) {
      toolName = stringArg(c.arguments[0]);
      if (isBoundaryContractObject(c.arguments[1])) contract = c.arguments[1];
      continue;
    }
    if (prop === "gate") {
      for (const arg of c.arguments) {
        gateNames.push(...gateNamesFromArg(arg, scope));
      }
    }
  }

  if (!toolName) return undefined;
  return {
    trigger: { mcp: { name: toolName } },
    gates: gateNames.length > 0 ? gateNames : undefined,
    ...(contract !== undefined ? { contract } : {}),
  };
}
