/**
 * Store schema tables, policies and declared columns.
 *
 * @module
 */

import type { DeclaredColumn, Store, TablePolicy } from "../../manifest/types.ts";
import {
  identifierName,
  stringArg,
  type AstNode,
  type CallExpression,
  type Identifier,
} from "../effects-infer.ts";
import type { ModelScanWarning } from "../effects-infer-model.ts";
import type { ProjectScope, SourceFile, DeclaredSchemaTable } from "./types.ts";
import {
  objectArg,
  enclosingConstName,
  objectProp,
  objectProperties,
  propKey,
  stringProp,
  stringArrayProp,
} from "./ast.ts";
import { parseFieldChain } from "./fields.ts";

export function collectSchemaTable(
  call: CallExpression,
  program: AstNode,
  scope: ProjectScope,
): void {
  const tableName = stringArg(call.arguments[0]);
  if (!tableName) return;
  const colsNode = objectArg(call.arguments[1]);
  const columns = colsNode ? parseDeclaredColumns(colsNode) : {};
  const extras = parseSchemaTableExtras(call.arguments[2]);
  const entry = { name: tableName, columns, ...extras };
  scope.schemaTables.set(tableName, entry);
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.schemaTables.set(bindingName, entry);
    // Declared table name, not the JS binding — resolved by
    // tableFromStoreChain so `const notesTable = store.schema.table("notes",
    // …)` still infers "sql:notes", matching what the kernel reads off the
    // live table object (see ../manifest/sql-resource.ts).
    scope.bindings.set(bindingName, { kind: "table", ref: tableName });
  }
}

/**
 * True when a `store.sql` options object gives `schema` as anything but an
 * inline table record: an identifier or a call, which may be an OKModel `schema()`.
 *
 * @param optsNode - Second argument of `store.sql`
 */
export function isModelSchemaOption(optsNode: AstNode | undefined): boolean {
  const schemaNode = objectProp(objectArg(optsNode), "schema");
  return schemaNode !== undefined && schemaNode.type !== "ObjectExpression";
}

/**
 * ` (path:line)` of a call inference warned about. The line is known when the
 * call is in the flow's own file; a helper in another file is named by path.
 *
 * @param file - File the flow is declared in
 * @param warning - What inference saw, and where
 */
export function locationOf(file: SourceFile, warning: ModelScanWarning): string {
  if (warning.file === "") return "";
  if (warning.file !== file.path || warning.start === undefined) return ` (${warning.file})`;
  const line = file.source.slice(0, warning.start).split("\n").length;
  return ` (${file.path}:${String(line)})`;
}

export function attachSchemaOption(
  optsNode: AstNode | undefined,
  store: Store,
  scope: ProjectScope,
  storeName: string,
  filePath: string,
): void {
  const opts = objectArg(optsNode);
  if (!opts) return;
  const schemaNode = objectProp(opts, "schema");
  if (!schemaNode) return;

  // schema: { notes } or schema: { notes: store.schema.table(...) }
  if (schemaNode.type === "ObjectExpression") {
    store.tables = store.tables ?? {};
    for (const prop of objectProperties(schemaNode)) {
      const key = propKey(prop);
      const value = (prop as AstNode & { value?: AstNode }).value;
      if (!key || !value) continue;

      if (value.type === "Identifier") {
        const id = (value as Identifier).name;
        const declared = scope.schemaTables.get(id) ?? scope.schemaTables.get(key);
        if (declared) {
          store.tables[declared.name] = tableFromDeclared(declared);
        } else {
          store.tables[key] = store.tables[key] ?? {};
        }
        continue;
      }

      if (value.type === "CallExpression") {
        const inline = parseInlineSchemaTable(value as CallExpression);
        if (inline) {
          store.tables[inline.name] = tableFromDeclared(inline);
          scope.schemaTables.set(inline.name, inline);
        }
      }
    }
    return;
  }

  // schema: appSchema (identifier). Its shape is unknown here: an OKModel
  // schema takes its tables from schema facts (see applySchemaFacts); a
  // namespace import of table-map tables keeps none, as before.
  if (schemaNode.type === "Identifier") {
    scope.modelRefs.push({
      store: storeName,
      identifier: (schemaNode as Identifier).name,
      file: filePath,
    });
  }
}

function parseInlineSchemaTable(call: CallExpression): DeclaredSchemaTable | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  if (identifierName(member.property) !== "table") return undefined;
  if (member.object.type !== "MemberExpression") return undefined;
  const inner = member.object as AstNode & {
    object: AstNode;
    property: AstNode;
  };
  if (identifierName(inner.object) !== "store" || identifierName(inner.property) !== "schema") {
    return undefined;
  }
  const tableName = stringArg(call.arguments[0]);
  if (!tableName) return undefined;
  const colsNode = objectArg(call.arguments[1]);
  return {
    name: tableName,
    columns: colsNode ? parseDeclaredColumns(colsNode) : {},
    ...parseSchemaTableExtras(call.arguments[2]),
  };
}

export function tableFromDeclared(t: DeclaredSchemaTable): {
  columns: Record<string, DeclaredColumn>;
  rls?: boolean;
  policies?: Record<string, TablePolicy>;
  tenantScoped?: boolean;
  search?: { engines: Array<"bm25" | "lsh"> };
} {
  const engines = searchEnginesFromColumns(t.columns);
  return {
    columns: t.columns,
    ...(t.rls ? { rls: true } : {}),
    ...(t.policies ? { policies: t.policies } : {}),
    ...(t.tenantScoped === false ? { tenantScoped: false } : {}),
    ...(engines ? { search: { engines } } : {}),
  };
}

function searchEnginesFromColumns(
  columns: Record<string, DeclaredColumn>,
): Array<"bm25" | "lsh"> | undefined {
  let bm25 = false;
  let lsh = false;
  for (const col of Object.values(columns)) {
    if (col.searchable) bm25 = true;
    if (col.embed) lsh = true;
  }
  if (!bm25 && !lsh) return undefined;
  const engines: Array<"bm25" | "lsh"> = [];
  if (bm25) engines.push("bm25");
  if (lsh) engines.push("lsh");
  return engines;
}

function parseSchemaTableExtras(
  node: AstNode | undefined,
): Pick<DeclaredSchemaTable, "rls" | "policies" | "tenantScoped"> {
  if (!node || node.type !== "ArrayExpression") return {};
  const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
  const policies: Record<string, TablePolicy> = {};
  let rls = false;
  let tenantScoped: boolean | undefined;
  for (const el of els) {
    if (!el || el.type !== "CallExpression") continue;
    const extra = parseSchemaTableExtra(el as CallExpression);
    if (!extra) continue;
    if (extra.kind === "rls") {
      rls = true;
      continue;
    }
    if (extra.kind === "unscoped") {
      tenantScoped = false;
      continue;
    }
    policies[extra.name] = extra.policy;
    rls = true;
  }
  return {
    ...(rls ? { rls: true } : {}),
    ...(Object.keys(policies).length > 0 ? { policies } : {}),
    ...(tenantScoped === false ? { tenantScoped: false } : {}),
  };
}

function parseSchemaTableExtra(
  call: CallExpression,
):
  | { kind: "rls" }
  | { kind: "unscoped" }
  | { kind: "policy"; name: string; policy: TablePolicy }
  | undefined {
  const callee = call.callee;
  if (callee.type !== "MemberExpression") return undefined;
  const member = callee as AstNode & { object: AstNode; property: AstNode };
  const method = identifierName(member.property);
  if (method === "rls" && isStoreSchemaCallee(member.object)) {
    return { kind: "rls" };
  }
  if (method === "unscoped" && isStoreSchemaCallee(member.object)) {
    return { kind: "unscoped" };
  }
  if (method === "policy" && isStoreSchemaCallee(member.object)) {
    const name = stringArg(call.arguments[0]);
    if (!name) return undefined;
    return {
      kind: "policy",
      name,
      policy: parseTablePolicyOptions(objectArg(call.arguments[1])),
    };
  }
  if (
    (method === "gate" || method === "owner" || method === "scope" || method === "tenant") &&
    isStoreSchemaPolicyCallee(member.object)
  ) {
    const key = stringArg(call.arguments[0]);
    if (!key) return undefined;
    const opts = objectArg(call.arguments[1]);
    const command = (stringProp(opts, "for") ??
      (method === "owner"
        ? "all"
        : method === "tenant"
          ? "all"
          : method === "scope"
            ? "insert"
            : "select")) as TablePolicy["for"];
    const slug = key.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "");
    const name = `${method}_${slug}_${command}`;
    const lit = `'${key.replaceAll("'", "''")}'`;
    const expr =
      method === "gate"
        ? `oke.gate() = ${lit}`
        : method === "owner"
          ? `${key} = oke.user()`
          : method === "tenant"
            ? `${key} = oke.tenant()`
            : `oke.has_scope(${lit})`;
    const policy: TablePolicy = {
      for: command,
      ...(command === "insert"
        ? { withCheck: expr }
        : command === "update" || command === "all"
          ? { using: expr, withCheck: expr }
          : { using: expr }),
    };
    return { kind: "policy", name, policy };
  }
  return undefined;
}

function isStoreSchemaCallee(node: AstNode): boolean {
  if (node.type !== "MemberExpression") return false;
  const member = node as AstNode & { object: AstNode; property: AstNode };
  return identifierName(member.object) === "store" && identifierName(member.property) === "schema";
}

function isStoreSchemaPolicyCallee(node: AstNode): boolean {
  if (node.type !== "MemberExpression") return false;
  const member = node as AstNode & { object: AstNode; property: AstNode };
  return identifierName(member.property) === "policy" && isStoreSchemaCallee(member.object);
}

function parseTablePolicyOptions(opts: AstNode | undefined): TablePolicy {
  const as = stringProp(opts, "as") as TablePolicy["as"];
  const forCmd = stringProp(opts, "for") as TablePolicy["for"];
  const using = stringProp(opts, "using");
  const withCheck = stringProp(opts, "withCheck");
  const toNode = objectProp(opts, "to");
  const to = stringArg(toNode) ?? stringArrayProp(opts, "to");
  return {
    ...(as ? { as } : {}),
    ...(to ? { to } : {}),
    ...(forCmd ? { for: forCmd } : {}),
    ...(using ? { using } : {}),
    ...(withCheck ? { withCheck } : {}),
  };
}

function parseDeclaredColumns(obj: AstNode): Record<string, DeclaredColumn> {
  const out: Record<string, DeclaredColumn> = {};
  for (const prop of objectProperties(obj)) {
    const key = propKey(prop);
    const value = (prop as AstNode & { value?: AstNode }).value;
    if (!key || !value) continue;
    const col = parseFieldChain(value, key);
    if (col) out[key] = col;
  }
  return out;
}
