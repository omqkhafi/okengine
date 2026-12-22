/**
 * Agents, MCP servers, config and driver protocols.
 *
 * @module
 */

import type { AiAgent, AiMcpServer } from "../../manifest/types.ts";
import {
  identifierName,
  resolveCallTarget,
  stringArg,
  type AstNode,
  type CallExpression,
  type Literal,
} from "../effects-infer.ts";
import type { ProjectScope } from "./types.ts";
import {
  objectArg,
  arrayProp,
  numberProp,
  enclosingConstName,
  stringArrayProp,
  stringProp,
  objectProp,
  objectProperties,
  propKey,
  boolProp,
} from "./ast.ts";

export function collectAgent(call: CallExpression, program: AstNode, scope: ProjectScope): void {
  const agentName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!agentName || !opts) return;
  const toolsArr = arrayProp(opts, "tools");
  const entries = (toolsArr ?? [])
    .map((el) => agentToolEntry(el, scope))
    .filter((entry): entry is { name: string; approval: boolean } => entry !== undefined);
  const tools = entries.map((entry) => entry.name);
  const agentCalls = tools.filter(
    (name) => scope.bindings.get(name)?.kind === "agent" || scope.ai.agents?.[name],
  );
  const approvals = Object.fromEntries(
    entries.filter((entry) => entry.approval).map((entry) => [entry.name, true as const]),
  );
  const agent: AiAgent = {
    ...(tools.length > 0 ? { tools } : {}),
    ...(Object.keys(approvals).length > 0 ? { approvals } : {}),
    ...(numberProp(opts, "maxSteps") !== undefined
      ? { maxSteps: numberProp(opts, "maxSteps") }
      : {}),
    ...(numberProp(opts, "maxDepth") !== undefined
      ? { maxDepth: numberProp(opts, "maxDepth") }
      : {}),
  };
  scope.ai.agents = scope.ai.agents ?? {};
  scope.ai.agents[agentName] = agent;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, {
      kind: "agent",
      ref: agentName,
      ...(agentCalls.length > 0 ? { agentCalls } : {}),
    });
  }
}

export function collectMcpServer(
  call: CallExpression,
  program: AstNode,
  scope: ProjectScope,
): void {
  const serverName = stringArg(call.arguments[0]);
  const opts = objectArg(call.arguments[1]);
  if (!serverName || !opts) return;
  const tools = stringArrayProp(opts, "tools") ?? [];
  const url = stringProp(opts, "url");
  const command = stringProp(opts, "command");
  const args = stringArrayProp(opts, "args");
  const authObj = objectProp(opts, "auth");
  const bearerNode = authObj ? objectProp(authObj, "bearer") : undefined;
  const bearerLit = stringArg(bearerNode);
  const bearerId = identifierName(bearerNode);
  const auth =
    bearerLit ??
    (bearerId
      ? scope.bindings.get(bearerId)?.kind === "secret"
        ? scope.bindings.get(bearerId)?.ref
        : bearerId
      : undefined);
  const server: AiMcpServer = {
    tools,
    ...(url ? { url } : {}),
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(auth ? { auth } : {}),
  };
  scope.ai.mcpServers = scope.ai.mcpServers ?? {};
  scope.ai.mcpServers[serverName] = server;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, { kind: "mcp-server", ref: serverName });
  }
}

export function collectConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  if (!opts) return;

  const tenancy = objectProp(opts, "tenancy");
  if (tenancy) {
    const isolation = stringProp(tenancy, "isolation");
    if (isolation === "row" || isolation === "schema" || isolation === "database") {
      scope.tenancy = { ...scope.tenancy, isolation };
    }
  }

  const i18n = objectProp(opts, "i18n");
  if (i18n) {
    scope.i18n = {
      ...(stringArrayProp(i18n, "locales") ? { locales: stringArrayProp(i18n, "locales") } : {}),
      ...(stringProp(i18n, "default") ? { default: stringProp(i18n, "default") } : {}),
    };
    const dir = objectProp(i18n, "dir");
    if (dir && dir.type === "ObjectExpression") {
      const dirMap: Record<string, "ltr" | "rtl"> = {};
      for (const prop of objectProperties(dir)) {
        const key = propKey(prop);
        const val = stringArg((prop as AstNode & { value?: AstNode }).value);
        if (key && (val === "ltr" || val === "rtl")) dirMap[key] = val;
      }
      if (Object.keys(dirMap).length > 0) {
        scope.i18n = { ...scope.i18n, dir: dirMap };
      }
    }
  }

  const topology = stringProp(opts, "topology");
  if (topology === "monolith" || topology === "services") {
    scope.topology = topology;
  }

  const images = objectProp(opts, "images");
  if (images) {
    const map: Record<string, string> = {};
    // Nested like `drivers`: `store.*` / `channel.*` flatten to dotted keys;
    // everything else (`vault`, `ai`, `pgdog`, `proxy`) is already flat.
    for (const nestKey of ["store", "channel"] as const) {
      const nested = objectProp(images, nestKey);
      if (!nested || nested.type !== "ObjectExpression") continue;
      for (const prop of objectProperties(nested)) {
        const key = propKey(prop);
        const val = stringArg((prop as AstNode & { value?: AstNode }).value);
        if (key && val) map[`${nestKey}.${key}`] = val;
      }
    }
    for (const prop of objectProperties(images)) {
      const key = propKey(prop);
      if (key === "store" || key === "channel") continue;
      const val = stringArg((prop as AstNode & { value?: AstNode }).value);
      if (key && val) map[key] = val;
    }
    if (Object.keys(map).length > 0) scope.images = map;
  }

  // drivers: prefer an explicit prod string[], else flatten nested role maps.
  const drivers = objectProp(opts, "drivers");
  if (drivers) {
    const prodArr = arrayProp(drivers, "prod");
    if (prodArr && prodArr.length > 0 && prodArr.every((el) => stringArg(el))) {
      scope.drivers.prod = prodArr.map((el) => stringArg(el)!).filter((x) => x.length > 0);
    } else {
      const prod = new Set<string>();
      collectDriverProtocols(drivers, "prod", prod);
      if (prod.size > 0) scope.drivers.prod = [...prod];
    }
  }
}

function collectDriverProtocols(node: AstNode, env: string, into: Set<string>): void {
  if (node.type !== "ObjectExpression") return;
  for (const prop of objectProperties(node)) {
    const key = propKey(prop);
    const value = (prop as AstNode & { value?: AstNode }).value;
    if (!value) continue;

    if (key === env) {
      if (value.type === "Literal" && typeof (value as Literal).value === "string") {
        into.add((value as Literal).value as string);
      } else if (value.type === "ObjectExpression") {
        const driver = stringProp(value, "driver");
        if (driver) into.add(driver);
        // Nested role objects may also use env keys.
        collectDriverProtocols(value, env, into);
      }
      continue;
    }

    if (value.type === "ObjectExpression") {
      // role: { dev, test, prod } or nested store: { sql: { prod } }
      const envVal = objectProp(value, env);
      if (envVal) {
        if (envVal.type === "Literal" && typeof (envVal as Literal).value === "string") {
          into.add((envVal as Literal).value as string);
        } else if (envVal.type === "ObjectExpression") {
          const driver = stringProp(envVal, "driver");
          if (driver) into.add(driver);
        }
      } else {
        collectDriverProtocols(value, env, into);
      }
    }
  }
}

function agentToolEntry(
  el: AstNode,
  scope: ProjectScope,
): { name: string; approval: boolean } | undefined {
  if (el.type === "ObjectExpression") {
    const nameNode = objectProp(el, "name");
    const raw =
      (nameNode ? resolveCallTarget(nameNode, scope.bindings) : undefined) ??
      stringArg(nameNode) ??
      identifierName(nameNode);
    if (!raw) return undefined;
    const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
    const approvalNode = objectProp(el, "approval");
    return {
      name,
      approval: approvalNode !== undefined && boolProp(el, "approval") !== false,
    };
  }
  const resolved = resolveCallTarget(el, scope.bindings);
  const raw = resolved ?? identifierName(el) ?? stringArg(el);
  if (!raw) return undefined;
  const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
  return { name, approval: false };
}
