/**
 * Small AST readers shared by the extraction passes.
 *
 * @module
 */

import {
  identifierName,
  stringArg,
  walk,
  type AstNode,
  type CallExpression,
  type Identifier,
  type Literal,
} from "../effects-infer.ts";
import type { ProjectScope } from "./types.ts";

// ── AST helpers ────────────────────────────────────────────────────────────

/** Leaf-to-root walk of `http.get("/x").public().live(signal)`. */
export function flattenMemberCallChain(leaf: AstNode): AstNode[] {
  const chain: AstNode[] = [];
  let current: AstNode = leaf;
  while (true) {
    if (current.type === "CallExpression") {
      chain.unshift(current);
      const callee = (current as CallExpression).callee;
      if (callee.type === "MemberExpression") {
        current = (callee as AstNode & { object: AstNode }).object;
        continue;
      }
      break;
    }
    if (current.type === "MemberExpression") {
      chain.unshift(current);
      current = (current as AstNode & { object: AstNode }).object;
      continue;
    }
    break;
  }
  return chain;
}

export function unwrapTsExpr(node: AstNode): AstNode {
  if (node.type === "TSAsExpression" || node.type === "TSTypeAssertion") {
    const expr = (node as AstNode & { expression?: AstNode }).expression;
    if (expr) return unwrapTsExpr(expr);
  }
  return node;
}

export function arrayMemberNames(node: AstNode): string[] {
  const elements = (node as AstNode & { elements?: readonly (AstNode | null)[] }).elements ?? [];
  const names: string[] = [];
  for (const el of elements) {
    if (!el) continue;
    const id = identifierName(unwrapTsExpr(el));
    if (id) names.push(id);
  }
  return names;
}

export function expandGateNames(
  members: readonly string[],
  scope: ProjectScope,
  seen: Set<string>,
): string[] {
  const out: string[] = [];
  for (const member of members) {
    if (seen.has(member)) continue;
    seen.add(member);
    const nested = scope.gateAllIds.get(member);
    if (nested) {
      out.push(...expandGateNames(nested, scope, seen));
      continue;
    }
    out.push(scope.gateIds.get(member) ?? member);
  }
  return out;
}

export function gateNamesFromArg(arg: AstNode, scope: ProjectScope): string[] {
  if (arg.type === "SpreadElement") {
    const inner = (arg as AstNode & { argument?: AstNode }).argument;
    if (!inner) return [];
    return gateNamesFromArg(unwrapTsExpr(inner), scope);
  }
  const unwrapped = unwrapTsExpr(arg);
  if (unwrapped.type === "ArrayExpression") {
    return expandGateNames(arrayMemberNames(unwrapped), scope, new Set());
  }
  if (unwrapped.type === "MemberExpression") {
    const member = unwrapped as AstNode & {
      object: AstNode;
      property: AstNode;
    };
    if (identifierName(member.object) === "gate" && identifierName(member.property) === "public") {
      return ["public"];
    }
  }
  const id = identifierName(unwrapped);
  if (!id) return [];
  return expandGateNames([id], scope, new Set());
}

export function enclosingConstName(call: CallExpression, program: AstNode): string | undefined {
  const targetStart = call.start;
  if (targetStart === undefined) return undefined;
  let found: string | undefined;
  walk(program, (node) => {
    if (found) return;
    if (node.type !== "VariableDeclarator") return;
    const id = (node as AstNode & { id?: AstNode }).id;
    const init = (node as AstNode & { init?: AstNode }).init;
    if (!id || !init) return;
    const name = identifierName(id);
    if (!name) return;
    if (containsOffset(init, targetStart)) found = name;
  });
  return found;
}

function containsOffset(root: AstNode, start: number): boolean {
  let found = false;
  walk(root, (node) => {
    if (node.start === start) found = true;
  });
  return found;
}

export function isInterpolatedTemplate(node: AstNode | undefined): boolean {
  if (!node || node.type !== "TemplateLiteral") return false;
  const exprs = (node as AstNode & { expressions?: readonly AstNode[] }).expressions;
  return (exprs?.length ?? 0) > 0;
}

export function objectArg(node: AstNode | undefined): AstNode | undefined {
  if (!node) return undefined;
  if (node.type === "ObjectExpression") return node;
  return undefined;
}

export function objectProp(obj: AstNode | undefined, key: string): AstNode | undefined {
  if (!obj || obj.type !== "ObjectExpression") return undefined;
  for (const prop of objectProperties(obj)) {
    if (propKey(prop) === key) {
      return (prop as AstNode & { value?: AstNode }).value;
    }
  }
  return undefined;
}

export function objectProperties(obj: AstNode): AstNode[] {
  return ((obj as AstNode & { properties?: AstNode[] }).properties ?? []).filter(
    (p) => p.type === "Property" || p.type === "ObjectProperty",
  );
}

export function propKey(prop: AstNode): string | undefined {
  const key = (prop as AstNode & { key?: AstNode }).key;
  if (!key) return undefined;
  if (key.type === "Identifier") return (key as Identifier).name;
  if (key.type === "Literal" && typeof (key as Literal).value === "string") {
    return (key as Literal).value as string;
  }
  return undefined;
}

export function stringProp(obj: AstNode | undefined, key: string): string | undefined {
  return stringArg(objectProp(obj, key));
}

export function numberProp(obj: AstNode | undefined, key: string): number | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "Literal") return undefined;
  const v = (node as Literal).value;
  return typeof v === "number" ? v : undefined;
}

export function boolProp(obj: AstNode | undefined, key: string): boolean | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "Literal") return undefined;
  const v = (node as Literal).value;
  return typeof v === "boolean" ? v : undefined;
}

export function stringArrayProp(obj: AstNode | undefined, key: string): string[] | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "ArrayExpression") return undefined;
  const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
  const out = els.map((el) => stringArg(el)).filter((x): x is string => typeof x === "string");
  return out;
}

export function arrayProp(obj: AstNode | undefined, key: string): AstNode[] | undefined {
  const node = objectProp(obj, key);
  if (!node || node.type !== "ArrayExpression") return undefined;
  return ((node as AstNode & { elements?: AstNode[] }).elements ?? []).filter(
    (el): el is AstNode => el !== null && el !== undefined,
  );
}

/**
 * 1-based line number for a byte offset.
 *
 * @param source - Source text
 * @param offset - Byte offset
 */
export function lineAt(source: string, offset: number): number {
  let line = 1;
  const end = Math.min(offset, source.length);
  for (let i = 0; i < end; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}
