/**
 * First pass: collect declarations and resolve references between them.
 *
 * @module
 */

import {
  identifierName,
  walk,
  type AstNode,
  type CallExpression,
  type Identifier,
} from "../effects-infer.ts";
import type { ProjectScope, DeclaredSchemaTable } from "./types.ts";
import { visitDeclarationCall } from "./declarations.ts";
import { objectArg, stringProp, unwrapTsExpr, arrayMemberNames, expandGateNames } from "./ast.ts";
import { applyOkeTenantConfig, applyOkeStoreSearchConfig } from "./project-config.ts";
import { recordConstInit } from "./flow-options.ts";
import { tableFromDeclared } from "./schema-tables.ts";

export function collectDeclarations(filePath: string, program: AstNode, scope: ProjectScope): void {
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      visitDeclarationCall(node as CallExpression, program, scope, filePath);
    }
    if (node.type === "VariableDeclarator") {
      visitDeclarator(node as AstNode, filePath, scope);
    }
  });

  // oke({ name, gate: { auth: { tenant } } })
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const call = node as CallExpression;
    if (identifierName(call.callee) !== "oke") return;
    const opts = objectArg(call.arguments[0]);
    const name = stringProp(opts, "name");
    if (name) scope.app = name;
    applyOkeTenantConfig(opts, scope);
    applyOkeStoreSearchConfig(opts, scope);
  });
}

function visitDeclarator(decl: AstNode, filePath: string, scope: ProjectScope): void {
  const id = (decl as AstNode & { id?: AstNode }).id;
  const init = (decl as AstNode & { init?: AstNode }).init;
  if (!id || !init) return;
  const name = identifierName(id);
  if (!name) return;
  recordConstInit(scope, filePath, name, unwrapTsExpr(init));

  // export const x = on(...) / flow(...) — flow export alias
  if (init.type === "CallExpression") {
    const call = init as CallExpression;
    const callee = identifierName(call.callee);
    if (callee === "on" || callee === "flow") {
      // Resolved in pass 2 once the flow name is known; stash export hint.
      scope.flowExports.set(name, name);
    }
  }

  // Re-exports / aliases: const canBook = bookingCreateGate
  if (init.type === "Identifier") {
    const target = (init as Identifier).name;
    const binding = scope.bindings.get(target);
    if (binding) scope.bindings.set(name, binding);
    const gateId = scope.gateIds.get(target);
    if (gateId) scope.gateIds.set(name, gateId);
    const allIds = scope.gateAllIds.get(target);
    if (allIds) scope.gateAllIds.set(name, allIds);
    if (scope.gateAllDecls.has(target)) scope.gateAllDecls.add(name);
  }

  const arrayInit = unwrapTsExpr(init);
  if (arrayInit.type === "ArrayExpression") {
    const members = arrayMemberNames(arrayInit);
    if (members.length > 0) scope.gateAllIds.set(name, members);
  }
}

export function finalizeRefs(scope: ProjectScope): void {
  for (const binding of scope.gateAllDecls) {
    const members = scope.gateAllIds.get(binding);
    if (!members) continue;
    scope.gates[binding] = {
      kind: "all",
      members: expandGateNames(members, scope, new Set()),
    };
  }
  if (scope.ai.agents) {
    for (const agent of Object.values(scope.ai.agents)) {
      if (!agent.tools) continue;
      agent.tools = agent.tools.map(
        (id) => scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id,
      );
    }
  }
  if (scope.ai.mcpServers) {
    for (const server of Object.values(scope.ai.mcpServers)) {
      if (!server.auth) continue;
      const binding = scope.bindings.get(server.auth);
      if (binding?.kind === "secret") server.auth = binding.ref;
    }
  }
  for (const journey of Object.values(scope.journeys)) {
    if (!journey.flows) continue;
    journey.flows = journey.flows.map(
      (id) => scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id,
    );
  }

  // Merge declared columns into store.tables (handles declare-after-sql order).
  for (const store of Object.values(scope.stores)) {
    if (!store.tables) continue;
    for (const [name, table] of Object.entries(store.tables)) {
      const declared = [...scope.schemaTables.values()].find((t) => t.name === name);
      if (!declared) continue;
      const existing = table.columns ?? {};
      if (Object.keys(existing).length === 0) {
        store.tables[name] = { ...table, ...tableFromDeclared(declared) };
      }
    }
  }

  // Orphan abstract tables (declared but not wired via store.sql schema):
  // attach under the first sql store, or create a synthetic "app" sql store.
  const attachedNames = new Set<string>();
  for (const store of Object.values(scope.stores)) {
    if (!store.tables) continue;
    for (const name of Object.keys(store.tables)) attachedNames.add(name);
  }
  const orphanByName = new Map<string, DeclaredSchemaTable>();
  for (const t of scope.schemaTables.values()) {
    if (!attachedNames.has(t.name)) orphanByName.set(t.name, t);
  }
  if (orphanByName.size > 0) {
    let target = Object.entries(scope.stores).find(([, s]) => s.facet === "sql")?.[1];
    if (!target) {
      scope.stores.app = scope.stores.app ?? { facet: "sql" };
      target = scope.stores.app!;
    }
    target.tables = target.tables ?? {};
    for (const t of orphanByName.values()) {
      if (target.tables[t.name]) continue;
      target.tables[t.name] = tableFromDeclared(t);
    }
  }
}
