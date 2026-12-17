/**
 * ESTree helpers shared by effect inference. Pure: no I/O, no manifest types.
 */

/** Minimal ESTree-shaped nodes produced by oxc-parser. */
export interface AstNode {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
  readonly [key: string]: unknown;
}

/** CallExpression node. */
export interface CallExpression extends AstNode {
  readonly type: "CallExpression";
  readonly callee: AstNode;
  readonly arguments: readonly AstNode[];
}

/** Identifier node. */
export interface Identifier extends AstNode {
  readonly type: "Identifier";
  readonly name: string;
}

/** Literal node. */
export interface Literal extends AstNode {
  readonly type: "Literal";
  readonly value: string | number | boolean | null;
}

/**
 * String literal argument.
 *
 * @param node - AST node
 */
export function stringArg(node: AstNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Literal" && typeof (node as Literal).value === "string") {
    return (node as Literal).value as string;
  }
  if (node.type === "TemplateLiteral") {
    const quasis = (node as AstNode & { quasis?: AstNode[] }).quasis;
    const exprs = (node as AstNode & { expressions?: AstNode[] }).expressions;
    if (quasis?.length === 1 && (exprs?.length ?? 0) === 0) {
      const cooked = (quasis[0] as AstNode & { value?: { cooked?: string } }).value?.cooked;
      if (typeof cooked === "string") return cooked;
    }
  }
  return undefined;
}

/**
 * Identifier name.
 *
 * @param node - AST node
 */
export function identifierName(node: AstNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return (node as Identifier).name;
  return undefined;
}

export const VALUE_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSTypeAssertion",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "AwaitExpression",
]);

export function walkSkipFunctions(root: AstNode, visit: (node: AstNode) => void): void {
  const rec = (node: AstNode): void => {
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (!isAstNode(item)) continue;
          visit(item);
          if (!isFunctionNode(item)) rec(item);
        }
      } else if (isAstNode(value)) {
        visit(value);
        if (!isFunctionNode(value)) rec(value);
      }
    }
  };
  rec(root);
}

export function functionParams(fn: AstNode): AstNode[] {
  return (fn as AstNode & { params?: AstNode[] }).params ?? [];
}

export function paramIdentifierName(param: AstNode): string | undefined {
  if (param.type === "Identifier") return identifierName(param);
  if (param.type === "AssignmentPattern" || param.type === "RestElement") {
    const inner =
      (param as AstNode & { left?: AstNode }).left ??
      (param as AstNode & { argument?: AstNode }).argument;
    return identifierName(inner);
  }
  return undefined;
}

export function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  );
}

export function unwrapValue(node: AstNode | undefined): AstNode | undefined {
  if (!node) return undefined;
  return unwrapValueNode(node);
}

export function unwrapValueNode(node: AstNode | undefined): AstNode | undefined {
  if (!node) return undefined;
  let current = node;
  for (let i = 0; i < 8; i++) {
    if (!VALUE_WRAPPERS.has(current.type)) break;
    const next =
      (current as AstNode & { expression?: AstNode }).expression ??
      (current as AstNode & { argument?: AstNode }).argument;
    if (!next) break;
    current = next;
  }
  return current;
}

export function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}
