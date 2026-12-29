/**
 * Flow and exposure options: effects, errors, SLO, contracts, idempotency.
 *
 * @module
 */

import type { FlowIdempotencyOption } from "../../kernel/idempotency.ts";
import type { Effects, Flow, JsonSchema, Slo } from "../../manifest/types.ts";
import { identifierName, stringArg, type AstNode, type Literal } from "../effects-infer.ts";
import { checkRoutePath, type RouteShapeKind } from "../route-shape.ts";
import { jsonSchemaFromAst, type SchemaExpandContext } from "../schema-from-ast.ts";
import {
  stringArrayProp,
  objectProperties,
  propKey,
  stringProp,
  objectProp,
  boolProp,
} from "./ast.ts";
import type { ProjectScope } from "./types.ts";

export function parseEffectsObject(node: AstNode | undefined): Effects | undefined {
  if (!node) return undefined;
  const effects: Effects = {};
  const reads = stringArrayProp(node, "reads");
  const writes = stringArrayProp(node, "writes");
  const emits = stringArrayProp(node, "emits");
  const sends = stringArrayProp(node, "sends");
  const asks = stringArrayProp(node, "asks");
  const embeds = stringArrayProp(node, "embeds");
  const secrets = stringArrayProp(node, "secrets");
  const calls = stringArrayProp(node, "calls");
  const fetches = stringArrayProp(node, "fetches");
  const decides = stringArrayProp(node, "decides");
  if (reads) effects.reads = reads as Effects["reads"];
  if (writes) effects.writes = writes as Effects["writes"];
  if (emits) effects.emits = emits;
  if (sends) effects.sends = sends;
  if (asks) effects.asks = asks;
  if (embeds) effects.embeds = embeds;
  if (secrets) effects.secrets = secrets;
  if (calls) effects.calls = calls;
  if (fetches) effects.fetches = fetches;
  if (decides) effects.decides = decides;
  return effects;
}

export function parseErrors(node: AstNode | undefined): Flow["errors"] | undefined {
  if (!node) return undefined;
  if (node.type === "ObjectExpression") {
    const names: string[] = [];
    for (const prop of objectProperties(node)) {
      const key = propKey(prop);
      if (key) names.push(key);
    }
    return names.length > 0 ? names : undefined;
  }
  if (node.type === "ArrayExpression") {
    const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
    const names = els
      .map((el) => stringArg(el) ?? identifierName(el))
      .filter((x): x is string => typeof x === "string");
    return names.length > 0 ? names : undefined;
  }
  return undefined;
}

export function parseSlo(node: AstNode | undefined): Slo | undefined {
  if (!node) return undefined;
  const availability = stringProp(node, "availability");
  const latencyObj = objectProp(node, "latency");
  const latency: Record<string, string> = {};
  if (latencyObj) {
    for (const prop of objectProperties(latencyObj)) {
      const key = propKey(prop);
      const val = stringArg((prop as AstNode & { value?: AstNode }).value);
      if (key && val) latency[key] = val;
    }
  }
  if (!availability && Object.keys(latency).length === 0) return undefined;
  return {
    ...(availability ? { availability } : {}),
    ...(Object.keys(latency).length > 0 ? { latency } : {}),
  };
}

export function recordConstInit(
  scope: ProjectScope,
  filePath: string,
  name: string,
  node: AstNode,
): void {
  const byFile = scope.constInitsByFile.get(filePath) ?? new Map<string, AstNode>();
  byFile.set(name, node);
  scope.constInitsByFile.set(filePath, byFile);
  const existing = scope.uniqueConstInits.get(name);
  if (existing === undefined) {
    scope.uniqueConstInits.set(name, { node, file: filePath });
    return;
  }
  if (existing.file !== filePath) {
    scope.uniqueConstInits.delete(name);
  }
}

/**
 * The `const` a name in a file stands for: its value, and the file that declares it.
 *
 * @param scope - Project scope
 * @param name - Local name
 * @param fromFile - File the name is used in
 */
export function resolveConst(
  scope: ProjectScope,
  name: string,
  fromFile: string,
): { node: AstNode; file: string } | undefined {
  // The binding the file's own imports lead to, through the tsconfig aliases.
  const where = scope.fxIndex.definition(fromFile, name);
  const defined = where && scope.constInitsByFile.get(where.file)?.get(where.name);
  if (defined && where) return { node: defined, file: where.file };
  const local = scope.constInitsByFile.get(fromFile)?.get(name);
  if (local) return { node: local, file: fromFile };
  return scope.uniqueConstInits.get(name);
}

function schemaExpandContext(scope: ProjectScope, filePath: string): SchemaExpandContext {
  return {
    filePath,
    resolveConst: (name, fromFile) => resolveConst(scope, name, fromFile),
    ...(scope.validators
      ? {
          validators: (node, file) => {
            const hit = scope.validators!.resolve(node, file);
            if (hit?.kind === "unresolved") warnValidator(scope, file, node, hit.reason);
            return hit;
          },
        }
      : {}),
  };
}

/** One warning per expression: `in` / `out` from `validators(app)` the Manifest cannot read. */
function warnValidator(scope: ProjectScope, file: string, node: AstNode, reason: string): void {
  const key = `${file}:${String(node.start ?? "")}`;
  if (scope.validatorWarned.has(key)) return;
  scope.validatorWarned.add(key);
  console.warn(
    `[oke extract] warn: ${file}: a contract built from validators(app) stays "…" in the Manifest: ${reason}.`,
  );
}

/**
 * `oke build` check: an HTTP route's `:params` and the path fields its `in` route
 * shape reads agree (OKE1903). Needs only the source of the shape call, so a route
 * whose Manifest `in` stays `"…"` is checked all the same.
 */
export function assertRouteShapePath(
  flowName: string,
  trigger: Flow["trigger"],
  inNode: AstNode | undefined,
  scope: ProjectScope,
  filePath: string,
): void {
  const http = trigger !== undefined && "http" in trigger ? trigger.http : undefined;
  if (http === undefined || inNode === undefined || scope.validators === undefined) return;
  const hit = scope.validators.resolve(inNode, filePath);
  if (hit === undefined) return;
  const route = hit.kind === "schema" || hit.kind === "unresolved" ? hit.route : undefined;
  const shape: RouteShapeKind | undefined =
    route !== undefined
      ? route.path === undefined
        ? undefined
        : { kind: "route", path: route.path }
      : hit.kind === "schema" && hit.shape !== "route"
        ? { kind: "body" }
        : undefined;
  if (shape === undefined) return;
  const message = checkRoutePath(
    {
      method: http.method,
      path: http.path,
      ...(route
        ? { table: route.receiver, form: route.form }
        : hit.kind === "schema" && hit.receiver !== undefined
          ? { table: hit.receiver }
          : {}),
    },
    shape,
  );
  if (message !== undefined) throw new Error(`${message} (flow "${flowName}")`);
}

export function schemaProp(
  obj: AstNode | undefined,
  key: string,
  scope: ProjectScope,
  filePath: string,
): JsonSchema | undefined {
  const node = objectProp(obj, key);
  if (!node) return undefined;
  const expanded = jsonSchemaFromAst(node, schemaExpandContext(scope, filePath));
  if (expanded) return expanded;
  // Identifier / member / call that we could not expand — spec excerpt placeholder.
  if (
    node.type === "Identifier" ||
    node.type === "MemberExpression" ||
    node.type === "CallExpression"
  ) {
    return "…";
  }
  const lit = stringArg(node);
  if (lit) return lit;
  return "…";
}

/** Read invoke contract fields from an exposure bag (`http.*` / `mcp.tool`). */
export function exposureSchemaProp(
  contract: AstNode | undefined,
  key: string,
  scope: ProjectScope,
  filePath: string,
): JsonSchema | undefined {
  return schemaProp(contract, key, scope, filePath);
}

/** True when an AST node looks like a {@link BoundaryContract} bag (not a path). */
export function isBoundaryContractObject(node: AstNode | undefined): node is AstNode {
  if (!node || node.type !== "ObjectExpression") return false;
  for (const prop of objectProperties(node)) {
    const key = propKey(prop);
    if (key === "in" || key === "out" || key === "errors" || key === "breaking") return true;
  }
  return false;
}

export function parseIdempotencyOption(
  opts: AstNode | undefined,
): FlowIdempotencyOption | undefined {
  const node = objectProp(opts, "idempotency");
  if (!node) return undefined;
  if (node.type === "Literal") {
    const value = (node as Literal).value;
    if (value === false) return false;
    if (value === "required") return "required";
  }
  if (node.type === "ObjectExpression") {
    const required = boolProp(node, "required");
    const ttl = stringProp(node, "ttl");
    return {
      ...(required !== undefined ? { required } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
    };
  }
  return undefined;
}

export function idempotencyRequired(option: FlowIdempotencyOption | undefined): boolean {
  return option === "required" || (typeof option === "object" && option.required === true);
}
