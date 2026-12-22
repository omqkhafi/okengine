/**
 * Effect inference for the OKModel client: `fx.store(db).<table>.<method>(…)`.
 *
 * The old handle names its table in an argument (`fx.store(db).select().from(t)`),
 * so inference reads a call chain. The client names it in a property
 * (`s.tasks.find(…)`), and the client travels: it is bound (`const s = …`),
 * destructured (`const { tasks } = …`), handed to a `tx` callback, and passed to
 * helpers. This pass follows that value instead of matching a shape.
 *
 * What a call needs is OKModel's own classification (`callKinds` from
 * `okmodel/calls`), the same list the run-time guard is told about: a method it
 * names `read` reads, `raw` is `raw`, anything else writes. A call this pass
 * cannot place on a table (a computed key, a client passed to a callee it cannot
 * resolve, a destructured `tx`) is a **broad** effect — read and write on the
 * whole store — plus a warning naming the call site. It is never `{}`: an empty
 * set becomes a deny-all token and turns idempotency off.
 */

import { callKinds } from "okmodel/calls";

import { sqlRawRef, sqlTableRef } from "../manifest/sql-resource.ts";
import type { FxCalleeResolution, InferBinding } from "./effects-infer.ts";
import {
  VALUE_WRAPPERS,
  functionParams,
  identifierName,
  isAstNode,
  isFunctionNode,
  stringArg,
  unwrapValue,
  type AstNode,
  type CallExpression,
} from "./ast-util.ts";

/** What {@link scanModelStores} needs from the caller. */
export interface ModelScanOptions {
  /** The flow's `do` handler. */
  readonly doNode: AstNode;
  /** Local name → binding; a `store` binding with `model: true` is an OKModel store. */
  readonly bindings: ReadonlyMap<string, InferBinding>;
  /** File that holds `doNode`. */
  readonly file?: string;
  /** Resolve a callee as seen from a file; absent when inference does not follow imports. */
  readonly resolveCallee?: (callee: AstNode, file: string) => FxCalleeResolution;
}

/** A call site the pass could not place on a table. */
export interface ModelScanWarning {
  /** What was seen, e.g. `passes the store client to "helper"`. */
  readonly detail: string;
  /** File the call is in. */
  readonly file: string;
  /** Source offset of the call in `file`, for the line number. */
  readonly start?: number;
  /** The store the broad effect landed on. */
  readonly store: string;
}

/** One `unscoped(reason)` call the pass saw on a client. */
export interface UnscopedUse {
  /** The literal reason, or `null` when it is missing, empty, or not a string literal. */
  readonly reason: string | null;
  /** File the call is in. */
  readonly file: string;
  /** Source offset of the call in `file`, for the line number. */
  readonly start?: number;
}

/** One `trusted(client, reason)` call the pass saw: it lifts the tenant check on raw SQL. */
export interface TrustedUse {
  /** The literal reason, or `null` when it is missing, empty, or not a string literal. */
  readonly reason: string | null;
  /** File the call is in. */
  readonly file: string;
  /** Source offset of the call in `file`, for the line number. */
  readonly start?: number;
}

/** What the pass found. */
export interface ModelScan {
  /** `sql:<table>`, or `sql:<store>` for a broad read. */
  readonly reads: ReadonlySet<string>;
  /** `sql:<table>`, `sql:<store>` for a broad write, `sql:<store>:raw` for `raw`. */
  readonly writes: ReadonlySet<string>;
  /** True when `raw(…)` was seen on an OKModel store. */
  readonly usesRaw: boolean;
  /** Broad effects, one per call site that could not be placed. */
  readonly warnings: readonly ModelScanWarning[];
  /** Every `unscoped(reason)` call on a client, once per call site. */
  readonly unscoped: readonly UnscopedUse[];
  /** Every `trusted(client, reason)` call on a client, once per call site. */
  readonly trusted: readonly TrustedUse[];
}

/** Members of the client that are not tables. */
const CLIENT_MEMBERS = new Set([
  "tx",
  "batch",
  "table",
  "use",
  "with",
  "for",
  "unscoped",
  "close",
  "connected",
  "capabilities",
  "statements",
  "advisoryLock",
  "notify",
  "procedure",
  "raw",
]);

/** Calls that return the same kind of handle: a scope, a feature, a view. */
const DERIVE = new Set(["with", "for", "unscoped", "use"]);

/** Client calls with no table: the guard asks for the store-level ref. */
const STORE_LEVEL = new Set(["batch", "advisoryLock", "notify", "procedure"]);

/** Client members that touch nothing. */
const INERT = new Set(["close", "connected", "capabilities", "statements"]);

/**
 * Methods of the old `SqlStoreHandle`. A store whose schema is not an OKModel
 * schema (a namespace of table-map tables) is also marked `model`, so these are
 * left to the chain walk instead of being read as unknown client calls.
 */
const HANDLE_METHODS = new Set([
  "select",
  "insert",
  "update",
  "delete",
  "upsert",
  "increment",
  "findById",
  "findMany",
  "findFirst",
  "exists",
  "count",
  "page",
  "search",
  "from",
  "raw",
  "transaction",
  "innerJoin",
  "leftJoin",
  "rightJoin",
  "fullJoin",
  "table",
]);

/** Wrappers OKModel documents as returning the handle they are given. */
const TRANSPARENT_CALLS = new Set(["trusted"]);

const MAX_DEPTH = 24;

type StoreValue =
  | { readonly kind: "client"; readonly store: string }
  /** `table` is `null` when the key is not a literal. */
  | {
      readonly kind: "table";
      readonly store: string;
      readonly table: string | null;
    };

type Decl =
  | { readonly type: "init"; readonly init: AstNode; readonly scope: Scope }
  | {
      readonly type: "pattern";
      readonly init: AstNode;
      readonly path: readonly (string | null)[];
      readonly scope: Scope;
    }
  | { readonly type: "value"; readonly value: StoreValue }
  | { readonly type: "fn"; readonly fn: AstNode; readonly scope: Scope }
  | { readonly type: "opaque" };

interface Scope {
  readonly parent: Scope | undefined;
  readonly decls: Map<string, Decl>;
  readonly file: string;
}

/**
 * Follow every OKModel client value in a flow body and say what it reads and writes.
 *
 * @param options - Handler, bindings, callee resolver
 */
export function scanModelStores(options: ModelScanOptions): ModelScan {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const warnings: ModelScanWarning[] = [];
  const unscopedUses = new Map<string, UnscopedUse>();
  const trustedUses = new Map<string, TrustedUse>();
  let usesRaw = false;
  const entered = new Set<string>();
  /** File of the function being scanned: a warning names where it was seen. */
  let currentFile = options.file ?? "";

  const broad = (store: string, detail: string, at: AstNode | undefined): void => {
    reads.add(store);
    writes.add(store);
    warnings.push({
      detail,
      store,
      file: currentFile,
      ...(at?.start !== undefined ? { start: at.start } : {}),
    });
  };

  const modelStore = (arg: AstNode | undefined): string | undefined => {
    const name = identifierName(unwrapValue(arg));
    const binding = name === undefined ? undefined : options.bindings.get(name);
    if (binding?.kind !== "store" || binding.facet !== "sql" || binding.model !== true) {
      return undefined;
    }
    return binding.ref;
  };

  const lookup = (scope: Scope | undefined, name: string): Decl | undefined => {
    for (let s = scope; s; s = s.parent) {
      const decl = s.decls.get(name);
      if (decl) return decl;
    }
    return undefined;
  };

  /** The store value `node` evaluates to, or `undefined` when it is not one. */
  const evalValue = (
    node: AstNode | undefined,
    scope: Scope,
    depth = 0,
  ): StoreValue | undefined => {
    const n = unwrapValue(node);
    if (!n || depth > MAX_DEPTH) return undefined;

    if (n.type === "Identifier") {
      const decl = lookup(scope, (n as AstNode & { name: string }).name);
      if (!decl) return undefined;
      if (decl.type === "value") return decl.value;
      if (decl.type === "init") return evalValue(decl.init, decl.scope, depth + 1);
      if (decl.type === "pattern") {
        return followPath(evalValue(decl.init, decl.scope, depth + 1), decl.path);
      }
      return undefined;
    }

    if (n.type === "ConditionalExpression") {
      const a = evalValue((n as AstNode & { consequent?: AstNode }).consequent, scope, depth + 1);
      const b = evalValue((n as AstNode & { alternate?: AstNode }).alternate, scope, depth + 1);
      return merge(a, b);
    }
    if (n.type === "LogicalExpression") {
      const a = evalValue((n as AstNode & { left?: AstNode }).left, scope, depth + 1);
      const b = evalValue((n as AstNode & { right?: AstNode }).right, scope, depth + 1);
      return merge(a, b);
    }

    if (n.type === "MemberExpression") {
      const member = n as AstNode & {
        object: AstNode;
        property: AstNode;
        computed?: boolean;
      };
      const base = evalValue(member.object, scope, depth + 1);
      if (base?.kind !== "client") return undefined;
      return tableOf(base, member, scope);
    }

    if (n.type === "CallExpression") {
      const call = n as CallExpression;
      const callee = unwrapValue(call.callee);
      if (!callee) return undefined;
      if (callee.type === "MemberExpression") {
        const member = callee as AstNode & {
          object: AstNode;
          property: AstNode;
          computed?: boolean;
        };
        const method = memberName(member);
        if (method === "store" && identifierName(unwrapValue(member.object)) === "fx") {
          const store = modelStore(call.arguments[0]);
          return store === undefined ? undefined : { kind: "client", store };
        }
        const base = evalValue(member.object, scope, depth + 1);
        if (!base || method === undefined) return undefined;
        if (base.kind === "client" && method === "table") {
          const name = stringArg(unwrapValue(call.arguments[0]));
          return { kind: "table", store: base.store, table: name ?? null };
        }
        if (DERIVE.has(method)) return base;
        return undefined;
      }
      if (callee.type === "Identifier" && TRANSPARENT_CALLS.has(identifierName(callee) ?? "")) {
        return evalValue(call.arguments[0], scope, depth + 1);
      }
    }
    return undefined;
  };

  const tableOf = (
    base: StoreValue & { kind: "client" },
    member: AstNode & { property: AstNode; computed?: boolean },
    scope: Scope,
  ): StoreValue | undefined => {
    if (member.computed === true) {
      const key = stringArg(unwrapValue(member.property));
      void scope;
      return { kind: "table", store: base.store, table: key ?? null };
    }
    const name = identifierName(member.property);
    if (name === undefined || CLIENT_MEMBERS.has(name)) return undefined;
    return { kind: "table", store: base.store, table: name };
  };

  const followPath = (
    base: StoreValue | undefined,
    path: readonly (string | null)[],
  ): StoreValue | undefined => {
    let value = base;
    for (const key of path) {
      if (value?.kind !== "client") return undefined;
      if (key === null) return { kind: "table", store: value.store, table: null };
      if (CLIENT_MEMBERS.has(key)) return undefined;
      value = { kind: "table", store: value.store, table: key };
    }
    return value;
  };

  const merge = (a: StoreValue | undefined, b: StoreValue | undefined): StoreValue | undefined => {
    if (!a || !b) return a ?? b;
    if (a.store !== b.store) return undefined;
    if (a.kind === "client" && b.kind === "client") return a;
    if (a.kind === "table" && b.kind === "table" && a.table === b.table) return a;
    return { kind: "table", store: a.store, table: null };
  };

  /** A scope for `fn`: its parameters shadow, its body's declarations are visible. */
  const scopeOf = (
    fn: AstNode,
    parent: Scope | undefined,
    file: string,
    bound: ReadonlyMap<number, StoreValue>,
  ): Scope => {
    const scope: Scope = { parent, decls: new Map(), file };
    functionParams(fn).forEach((param, index) => {
      bindParam(param, bound.get(index), scope);
    });
    const body = (fn as AstNode & { body?: AstNode }).body;
    if (body) declare(body, scope);
    return scope;
  };

  const bindParam = (param: AstNode, value: StoreValue | undefined, scope: Scope): void => {
    if (param.type === "Identifier") {
      const name = (param as AstNode & { name: string }).name;
      scope.decls.set(name, value ? { type: "value", value } : { type: "opaque" });
      return;
    }
    if (param.type === "AssignmentPattern") {
      bindParam((param as AstNode & { left: AstNode }).left, value, scope);
      return;
    }
    if (param.type === "RestElement") {
      bindParam((param as AstNode & { argument: AstNode }).argument, undefined, scope);
      return;
    }
    if (param.type === "ObjectPattern" || param.type === "ArrayPattern") {
      bindPattern(param, scope, (target, path) => {
        const bound = followPath(value, path);
        scope.decls.set(target, bound ? { type: "value", value: bound } : { type: "opaque" });
      });
    }
  };

  /**
   * Visit each binding a pattern introduces: its name and the key path from the
   * value the pattern destructures. A key that is not a literal is `null`.
   */
  const bindPattern = (
    pattern: AstNode,
    scope: Scope,
    bind: (name: string, path: readonly (string | null)[]) => void,
    prefix: readonly (string | null)[] = [],
  ): void => {
    if (pattern.type === "Identifier") {
      bind((pattern as AstNode & { name: string }).name, prefix);
      return;
    }
    if (pattern.type === "AssignmentPattern") {
      bindPattern((pattern as AstNode & { left: AstNode }).left, scope, bind, prefix);
      return;
    }
    if (pattern.type === "RestElement") {
      bindPattern((pattern as AstNode & { argument: AstNode }).argument, scope, bind, [
        ...prefix,
        null,
      ]);
      return;
    }
    if (pattern.type === "ArrayPattern") {
      const elements = (pattern as AstNode & { elements?: (AstNode | null)[] }).elements ?? [];
      for (const element of elements) {
        if (element) bindPattern(element, scope, bind, [...prefix, null]);
      }
      return;
    }
    if (pattern.type !== "ObjectPattern") return;
    const props = (pattern as AstNode & { properties?: AstNode[] }).properties ?? [];
    for (const prop of props) {
      if (prop.type === "RestElement") {
        bindPattern((prop as AstNode & { argument: AstNode }).argument, scope, bind, [
          ...prefix,
          null,
        ]);
        continue;
      }
      const key = (prop as AstNode & { key?: AstNode; computed?: boolean }).key;
      const computed = (prop as AstNode & { computed?: boolean }).computed === true;
      const name = computed ? stringArg(unwrapValue(key)) : (identifierName(key) ?? stringArg(key));
      const value = (prop as AstNode & { value?: AstNode }).value;
      if (value) bindPattern(value, scope, bind, [...prefix, name ?? null]);
    }
  };

  /** Declare the `const`/`let`/function names of a function body in `scope`. */
  const declare = (body: AstNode, scope: Scope): void => {
    const visit = (node: AstNode): void => {
      if (node.type === "FunctionDeclaration") {
        const name = identifierName((node as AstNode & { id?: AstNode }).id);
        if (name) scope.decls.set(name, { type: "fn", fn: node, scope });
        return;
      }
      if (node.type !== "VariableDeclarator") return;
      const id = (node as AstNode & { id?: AstNode }).id;
      const init = (node as AstNode & { init?: AstNode | null }).init;
      if (!id || !init) return;
      if (id.type === "Identifier") {
        const name = (id as AstNode & { name: string }).name;
        const fn = unwrapValue(init);
        scope.decls.set(
          name,
          fn && isFunctionNode(fn) ? { type: "fn", fn, scope } : { type: "init", init, scope },
        );
        return;
      }
      bindPattern(id, scope, (name, path) => {
        scope.decls.set(name, { type: "pattern", init, path, scope });
      });
    };
    visit(body);
    walkBody(body, visit);
  };

  /** Every node of `root` outside nested functions. */
  const walkBody = (root: AstNode, visit: (node: AstNode) => void): void => {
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
  };

  const classify = (method: string, first: AstNode | undefined): "read" | "write" | "raw" => {
    const kind = (callKinds as Readonly<Record<string, "read" | "write" | "raw">>)[method];
    if (kind === undefined) return "write";
    // `find({ lock })` takes row locks: OKModel reports it as a write.
    if (method === "find" && hasLock(first)) return "write";
    return kind;
  };

  const hasLock = (arg: AstNode | undefined): boolean => {
    const obj = unwrapValue(arg);
    if (!obj || obj.type !== "ObjectExpression") return false;
    const props = (obj as AstNode & { properties?: AstNode[] }).properties ?? [];
    return props.some((prop) => {
      const key = (prop as AstNode & { key?: AstNode }).key;
      return (identifierName(key) ?? stringArg(key)) === "lock";
    });
  };

  const record = (kind: "read" | "write", ref: string): void => {
    (kind === "read" ? reads : writes).add(ref);
  };

  /** The effect of `method` on `value`. */
  const applyMethod = (value: StoreValue, method: string, call: CallExpression): void => {
    const kind = classify(method, call.arguments[0]);
    if (kind === "raw") {
      usesRaw = true;
      writes.add(sqlRawRef(value.store));
      return;
    }
    if (value.kind === "table" && value.table === null) {
      broad(value.store, `calls ${method} on a table chosen by a computed key`, call);
      return;
    }
    record(kind, value.kind === "table" ? sqlTableRef(value.table!) : value.store);
  };

  const enterFunction = (
    fn: AstNode,
    parent: Scope | undefined,
    file: string,
    bound: ReadonlyMap<number, StoreValue>,
    depth: number,
  ): void => {
    const signature = [...bound.entries()]
      .map(([i, v]) => `${i}:${v.kind}:${v.store}:${v.kind === "table" ? v.table : ""}`)
      .join(",");
    const key = `${file}:${fn.start ?? 0}:${signature}`;
    if (entered.has(key) || depth > MAX_DEPTH) return;
    entered.add(key);
    scan(fn, scopeOf(fn, parent, file, bound), depth);
  };

  /** The function `callee` names, found in `scope` or by the caller's resolver. */
  const resolveFunction = (
    callee: AstNode,
    scope: Scope,
  ): { fn: AstNode; scope: Scope | undefined; file: string } | undefined => {
    const name = identifierName(callee);
    const decl = name === undefined ? undefined : lookup(scope, name);
    if (decl?.type === "fn") return { fn: decl.fn, scope: decl.scope, file: scope.file };
    if (decl !== undefined || options.resolveCallee === undefined) return undefined;
    const resolved = options.resolveCallee(callee, scope.file);
    if (resolved.kind !== "function") return undefined;
    return {
      fn: resolved.fn,
      scope: undefined,
      file: resolved.file ?? scope.file,
    };
  };

  /** Walk `fn`'s body in `scope`, recording what its store values do. */
  const scan = (fn: AstNode, scope: Scope, depth: number): void => {
    const body = (fn as AstNode & { body?: AstNode }).body;
    if (!body) return;
    const outer = currentFile;
    currentFile = scope.file;
    try {
      walk(fn, body, scope, depth);
    } finally {
      currentFile = outer;
    }
  };

  const walk = (fn: AstNode, body: AstNode, scope: Scope, depth: number): void => {
    const visit = (node: AstNode, parent: AstNode | undefined): void => {
      if (isFunctionNode(node) && node !== fn) {
        // A closure sees this scope; its own parameters shadow. A `tx`
        // callback is handled where the `tx` call is, with its client bound.
        if (!callbacks.has(node)) enterFunction(node, scope, scope.file, new Map(), depth + 1);
        return;
      }
      if (node.type === "CallExpression") handleCall(node as CallExpression, scope, depth);
      if (node.type === "VariableDeclarator") checkDestructure(node, scope);
      checkEscape(node, parent, scope);
      for (const [key, value] of Object.entries(node)) {
        // A declared name is not a use of the value.
        if (key === "id" && node.type === "VariableDeclarator") continue;
        const through = VALUE_WRAPPERS.has(node.type) ? parent : node;
        if (Array.isArray(value)) {
          for (const item of value) if (isAstNode(item)) visit(item, through);
        } else if (isAstNode(value)) {
          visit(value, through);
        }
      }
    };
    visit(body, undefined);
  };

  /** `tx` callbacks and helper bodies already entered with their values bound. */
  const callbacks = new WeakSet<AstNode>();

  const handleCall = (call: CallExpression, scope: Scope, depth: number): void => {
    const callee = unwrapValue(call.callee);
    if (!callee) return;

    if (callee.type === "MemberExpression") {
      const member = callee as AstNode & {
        object: AstNode;
        property: AstNode;
        computed?: boolean;
      };
      const method = memberName(member);
      // `fx.live(table, { query })`: a live read of that table, whatever `query` holds.
      if (method === "live" && identifierName(unwrapValue(member.object)) === "fx") {
        const table = evalValue(call.arguments[0], scope);
        if (table?.kind === "table") {
          if (table.table === null) {
            broad(table.store, "reads live a table chosen by a computed key", call);
          } else record("read", sqlTableRef(table.table));
          return;
        }
      }
      const base = evalValue(member.object, scope);
      if (base && method !== undefined) {
        callOnValue(base, method, call, scope, depth);
        return;
      }
      if (base && method === undefined) {
        broad(base.store, "calls a method chosen by a computed key", call);
        return;
      }
      // `ns.raw(client, …)` / `ns.trusted(client, …)` from a namespace import of okmodel.
      if (method === "raw") rawCall(call, scope);
      else if (method === "trusted") noteTrusted(call, scope);
    } else if (callee.type === "Identifier") {
      const name = identifierName(callee)!;
      if (name === "raw" && lookup(scope, "raw") === undefined) {
        rawCall(call, scope);
        return;
      }
      if (name === "trusted" && lookup(scope, "trusted") === undefined) noteTrusted(call, scope);
    }

    // A call that takes a store value (or fx) as an argument.
    const values = call.arguments.map((arg) => evalValue(arg, scope));
    const hasFx = call.arguments.some((arg) => identifierName(unwrapValue(arg)) === "fx");
    if (!values.some((v) => v !== undefined) && !hasFx) return;
    const target = resolveFunction(callee, scope);
    if (target) {
      const bound = new Map<number, StoreValue>();
      values.forEach((value, index) => {
        if (value) bound.set(index, value);
      });
      enterFunction(target.fn, target.scope, target.file, bound, depth + 1);
      return;
    }
    if (!TRANSPARENT_CALLS.has(identifierName(callee) ?? "")) {
      const label = calleeLabel(callee);
      for (const value of values) {
        if (value)
          broad(
            value.store,
            `passes the store client to ${label}, which inference cannot resolve`,
            call,
          );
      }
    }
  };

  const callOnValue = (
    base: StoreValue,
    method: string,
    call: CallExpression,
    scope: Scope,
    depth: number,
  ): void => {
    if (base.kind === "table") {
      if (DERIVE.has(method)) return;
      applyMethod(base, method, call);
      return;
    }
    if (method === "tx") {
      const fn = [...call.arguments]
        .reverse()
        .map(unwrapValue)
        .find((a) => a && isFunctionNode(a));
      if (fn) {
        callbacks.add(fn);
        enterFunction(fn, scope, scope.file, new Map([[0, base]]), depth + 1);
      } else {
        broad(base.store, "calls tx with a callback inference cannot see", call);
      }
      return;
    }
    if (STORE_LEVEL.has(method)) {
      record(classify(method, call.arguments[0]) === "read" ? "read" : "write", base.store);
      return;
    }
    if (method === "unscoped") noteUnscoped(call);
    if (DERIVE.has(method) || method === "table" || INERT.has(method)) return;
    if (HANDLE_METHODS.has(method)) return; // the chain walk reads the old handle
    broad(base.store, `calls "${method}" on the store client`, call);
  };

  /** `client.unscoped(reason)`: the reason must be a non-empty string literal. */
  const noteUnscoped = (call: CallExpression): void => {
    const reason = stringArg(unwrapValue(call.arguments[0]));
    const key = `${currentFile}:${String(call.start ?? 0)}`;
    unscopedUses.set(key, {
      reason: reason !== undefined && reason.trim().length > 0 ? reason.trim() : null,
      file: currentFile,
      ...(call.start !== undefined ? { start: call.start } : {}),
    });
  };

  /**
   * `trusted(client, reason)` on a store client: it lifts the tenant check on raw SQL, so the
   * call and its reason are recorded. The reason must be a non-empty string literal.
   */
  const noteTrusted = (call: CallExpression, scope: Scope): void => {
    if (!evalValue(call.arguments[0], scope)) return;
    const reason = stringArg(unwrapValue(call.arguments[1]));
    trustedUses.set(`${currentFile}:${String(call.start ?? 0)}`, {
      reason: reason !== undefined && reason.trim().length > 0 ? reason.trim() : null,
      file: currentFile,
      ...(call.start !== undefined ? { start: call.start } : {}),
    });
  };

  const rawCall = (call: CallExpression, scope: Scope): void => {
    const value = evalValue(call.arguments[0], scope);
    if (!value) return;
    usesRaw = true;
    writes.add(sqlRawRef(value.store));
  };

  /** A store value in a position this pass does not follow. */
  const checkEscape = (node: AstNode, parent: AstNode | undefined, scope: Scope): void => {
    if (
      node.type !== "Identifier" &&
      node.type !== "MemberExpression" &&
      node.type !== "CallExpression"
    ) {
      return;
    }
    if (isMemberObject(node, parent) || isTypePosition(parent)) return;
    const value = evalValue(node, scope);
    if (!value) return;
    if (parent === undefined) return;
    if (
      parent.type === "ExpressionStatement" ||
      parent.type === "VariableDeclarator" ||
      parent.type === "CallExpression" ||
      parent.type === "ConditionalExpression" ||
      parent.type === "LogicalExpression" ||
      parent.type === "AwaitExpression"
    ) {
      return;
    }
    if (
      parent.type === "ReturnStatement" ||
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "ObjectExpression" ||
      parent.type === "Property" ||
      parent.type === "ObjectProperty" ||
      parent.type === "ArrayExpression" ||
      parent.type === "SpreadElement" ||
      parent.type === "AssignmentExpression"
    ) {
      broad(value.store, "lets the store client escape the function", node);
    }
  };

  /** `const { tx } = client`: a client method taken off its object cannot be followed. */
  const checkDestructure = (node: AstNode, scope: Scope): void => {
    const id = (node as AstNode & { id?: AstNode }).id;
    const init = (node as AstNode & { init?: AstNode | null }).init;
    if (!id || !init || id.type === "Identifier") return;
    const value = evalValue(init, scope);
    if (!value) return;
    const taken: string[] = [];
    bindPattern(id, scope, (_name, path) => {
      const first = path[0];
      // `const { unscoped } = client` hides the reason from the compiler: refused as no reason.
      if (value.kind === "client" && first === "unscoped") {
        unscopedUses.set(`${currentFile}:${String(node.start ?? 0)}`, {
          reason: null,
          file: currentFile,
          ...(node.start !== undefined ? { start: node.start } : {}),
        });
      }
      if (value.kind === "table") taken.push(first ?? "…");
      else if (first === null || (first !== undefined && CLIENT_MEMBERS.has(first))) {
        if (first === null || !INERT.has(first)) taken.push(first ?? "…");
      }
    });
    if (taken.length > 0) {
      broad(
        value.store,
        `destructures ${taken.map((t) => `"${t}"`).join(", ")} off the store ${value.kind === "table" ? "table" : "client"}, which inference cannot follow`,
        node,
      );
    }
  };

  const isMemberObject = (node: AstNode, parent: AstNode | undefined): boolean =>
    parent?.type === "MemberExpression" &&
    (parent as AstNode & { object?: AstNode }).object === node;

  const isTypePosition = (parent: AstNode | undefined): boolean =>
    parent !== undefined && parent.type.startsWith("TS") && !VALUE_WRAPPERS.has(parent.type);

  const memberName = (
    member: AstNode & { property: AstNode; computed?: boolean },
  ): string | undefined =>
    member.computed === true
      ? stringArg(unwrapValue(member.property))
      : identifierName(member.property);

  const calleeLabel = (callee: AstNode): string => {
    const name = identifierName(callee);
    return name === undefined ? "a callee" : `"${name}"`;
  };

  // Entry: the flow's `do` handler. An expression body is scanned as a body.
  const file = options.file ?? "";
  const root = options.doNode;
  if (isFunctionNode(root)) {
    scan(root, scopeOf(root, undefined, file, new Map()), 0);
  } else {
    const scope: Scope = { parent: undefined, decls: new Map(), file };
    declare(root, scope);
    scan({ type: "ArrowFunctionExpression", params: [], body: root } as AstNode, scope, 0);
  }

  return {
    reads,
    writes,
    usesRaw,
    warnings,
    unscoped: [...unscopedUses.values()],
    trusted: [...trustedUses.values()],
  };
}
