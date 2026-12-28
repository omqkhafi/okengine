/**
 * One scope grammar — parse, format, validate, delegate.
 *
 * Code, the Manifest, and role editors all read scope strings through this
 * module. Plain functions and plain types; no registry, no decorators.
 *
 * ```text
 * invoices:read            resource : action
 * invoices:read:own        … limited to rows the principal owns
 * invoices.total:read      resource.field : action
 * invoices:publish         a named action (any action that is not standard)
 * console:sql              operator scope: console : name
 * console:view-as:write    operator scope: console : name : action
 * console:*                every operator scope
 * ```
 *
 * `console` is the operator plane. Anything else is the user plane.
 */

import type { Manifest } from "../manifest/types.ts";
import { throwOke } from "../kernel/errors.ts";
import type { AuthPlane } from "./planes.ts";

/** Plane a scope belongs to — the same two planes as {@link AuthPlane}. */
export type ScopePlane = AuthPlane;

/** Conditions the grammar knows. `own`: only rows the principal owns. */
export const SCOPE_CONDITIONS = ["own"] as const;

/** A condition suffix (`invoices:read:own`). */
export type ScopeCondition = (typeof SCOPE_CONDITIONS)[number];

/** Actions every store table resource carries. Any other action is a named action. */
export const STANDARD_ACTIONS = ["read", "write", "create", "update", "delete"] as const;

/** Operator scopes the Console defines itself. Others derive from Console flows. */
export const OPERATOR_SCOPES = [
  "console:sql",
  "console:view-as",
  "console:view-as:write",
  "console:vault",
  "console:team",
] as const;

/** Reserved first segment of every operator scope. */
const OPERATOR_NS = "console";

/** A scope string as written in code: `res:act`, `console:sql`, … */
export type ScopeString = `${string}:${string}`;

/** User-plane scope: `resource[.field]:action[:own]`. */
export interface AppScope {
  readonly plane: "user";
  readonly resource: string;
  readonly field?: string;
  readonly action: string;
  readonly condition?: ScopeCondition;
}

/** Operator-plane scope: `console:name[:action]`; `name` is `*` for the wildcard. */
export interface OperatorScope {
  readonly plane: "operator";
  readonly name: string;
  readonly action?: string;
}

/** A parsed scope, discriminated by `plane`. */
export type Scope = AppScope | OperatorScope;

/** Why a string is not a scope. */
export type ScopeInvalidReason = "empty" | "shape" | "segment" | "condition";

/** Result of {@link tryParseScope}. */
export type ScopeParse =
  | { readonly ok: true; readonly scope: Scope }
  | { readonly ok: false; readonly reason: ScopeInvalidReason; readonly message: string };

/** One name: lowercase letters, digits, `_` and `-`, starting with a letter. */
const NAME = /^[a-z][a-z0-9_-]*$/;
/** A dotted action: `publish`, `create.confirm`, `invoke-as`. */
const DOTTED = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*$/;

function bad(reason: ScopeInvalidReason, message: string): ScopeParse {
  return { ok: false, reason, message };
}

/**
 * Parse a scope string. Never throws.
 *
 * @param input - `res:act`, `res:act:own`, `res.field:act`, `console:name[:action]`
 */
export function tryParseScope(input: string): ScopeParse {
  if (typeof input !== "string" || input.length === 0) {
    return bad("empty", "a scope is a non-empty string");
  }
  const parts = input.split(":");
  if (parts.length < 2 || parts.length > 3) {
    return bad("shape", "expected resource:action, resource:action:own, or console:name[:action]");
  }
  const head = parts[0]!;
  const second = parts[1]!;
  const third = parts[2];

  if (head === OPERATOR_NS) {
    if (second === "*") {
      return third === undefined
        ? { ok: true, scope: { plane: "operator", name: "*" } }
        : bad("shape", "console:* takes no action");
    }
    if (!DOTTED.test(second)) return bad("segment", `"${second}" is not a valid operator name`);
    if (third === undefined) return { ok: true, scope: { plane: "operator", name: second } };
    if (!DOTTED.test(third)) return bad("segment", `"${third}" is not a valid action`);
    return { ok: true, scope: { plane: "operator", name: second, action: third } };
  }

  const names = head.split(".");
  if (names.length > 2) return bad("shape", "a scope names a resource and at most one field");
  const [resource, field] = names as [string, string | undefined];
  if (!NAME.test(resource)) return bad("segment", `"${resource}" is not a valid resource`);
  if (field !== undefined && !NAME.test(field)) {
    return bad("segment", `"${field}" is not a valid field`);
  }
  if (!DOTTED.test(second)) return bad("segment", `"${second}" is not a valid action`);
  if (third !== undefined && !(SCOPE_CONDITIONS as readonly string[]).includes(third)) {
    return bad(
      "condition",
      `"${third}" is not a condition (known: ${SCOPE_CONDITIONS.join(", ")})`,
    );
  }
  return {
    ok: true,
    scope: {
      plane: "user",
      resource,
      ...(field !== undefined ? { field } : {}),
      action: second,
      ...(third !== undefined ? { condition: third as ScopeCondition } : {}),
    },
  };
}

/**
 * Parse a scope string.
 *
 * @param input - Scope string
 * @param where - Where it was declared, for the error (default: the scope itself)
 * @throws OkeError OKE1400 when `input` is not a scope
 */
export function parseScope(input: string, where = "scope"): Scope {
  const r = tryParseScope(input);
  if (r.ok) return r.scope;
  return throwOke("SCOPE_INVALID", { scope: String(input), where, reason: r.message });
}

/**
 * Write a parsed scope back as its string. `formatScope(parseScope(s)) === s`
 * for every valid `s`.
 *
 * @param scope - Parsed scope
 */
export function formatScope(scope: Scope): string {
  if (scope.plane === "operator") {
    return `${OPERATOR_NS}:${scope.name}${scope.action !== undefined ? `:${scope.action}` : ""}`;
  }
  const head = scope.field !== undefined ? `${scope.resource}.${scope.field}` : scope.resource;
  return `${head}:${scope.action}${scope.condition !== undefined ? `:${scope.condition}` : ""}`;
}

/**
 * Plane of a scope string. Total: a string that is not a valid scope is a
 * user-plane name unless it starts with the operator namespace.
 *
 * @param input - Scope string
 */
export function scopePlane(input: string): ScopePlane {
  return input === OPERATOR_NS || input.startsWith(`${OPERATOR_NS}:`) ? "operator" : "user";
}

/**
 * Whether `held` grants everything `wanted` names.
 *
 * Exact match always covers. Beyond that, a scope covers a narrower one:
 * `res:act` covers `res.field:act` and `res:act:own`; `res.field:act` covers
 * `res.field:act:own`; `console:*` covers every operator scope. Nothing else is
 * implied: `console:view-as:write` does not cover `console:view-as`.
 *
 * @param held - A scope the holder has
 * @param wanted - The scope in question
 */
export function covers(held: string, wanted: string): boolean {
  if (held === wanted) return true;
  const h = tryParseScope(held);
  const w = tryParseScope(wanted);
  if (!h.ok || !w.ok) return false;
  const a = h.scope;
  const b = w.scope;
  if (a.plane === "operator") return b.plane === "operator" && a.name === "*";
  if (b.plane === "operator") return false;
  return (
    a.resource === b.resource &&
    a.action === b.action &&
    (a.field === undefined || a.field === b.field) &&
    (a.condition === undefined || a.condition === b.condition)
  );
}

/**
 * Scopes in `wanted` that `holder` does not hold.
 *
 * @param holder - Scopes the grantor holds
 * @param wanted - Scopes it would grant
 */
export function ungrantable(holder: Iterable<string>, wanted: Iterable<string>): string[] {
  const held = [...holder];
  return [...wanted].filter((scope) => !held.some((h) => covers(h, scope)));
}

/**
 * The delegation rule: nobody grants scopes they do not hold.
 *
 * @param holder - Scopes the grantor holds
 * @param wanted - Scopes it would grant (a role, a key, an invoke-as)
 */
export function canGrant(holder: Iterable<string>, wanted: Iterable<string>): boolean {
  return ungrantable(holder, wanted).length === 0;
}

/** What a boot may name in a scope. Derive it from a Manifest or write it by hand. */
export interface ScopeResource {
  /** Fields a `res.field:act` scope may name. */
  readonly fields?: readonly string[];
  /** Actions: the standard ones for a table, the named ones of a unit. */
  readonly actions: readonly string[];
  /** Conditions the resource supports (`own` needs rows). */
  readonly conditions?: readonly ScopeCondition[];
}

/** Every resource and operator scope a boot may name. */
export interface ScopeCatalog {
  readonly resources: Readonly<Record<string, ScopeResource>>;
  /** Exact operator scopes (`console:sql`). `console:*` is always valid. */
  readonly operator: readonly string[];
}

/** Resources the engine itself defines. */
const BUILTIN_RESOURCES: Readonly<Record<string, ScopeResource>> = {
  pii: { actions: ["reveal"] },
  store: { fields: ["sql", "kv", "files", "index"], actions: ["read", "write"] },
  signals: { actions: ["replay"] },
  vault: { actions: ["read"] },
};

/** Operator scopes that come from Console flows rather than {@link OPERATOR_SCOPES}. */
const BUILTIN_OPERATOR: readonly string[] = [
  "console:flows:invoke-as",
  "console:store.sql:read",
  "console:store.sql:write",
  "console:signals:replay",
  "console:signals:purge",
];

/**
 * The resource a table's scopes name. A scope resource is lower case, so a
 * table name with capitals is written in `snake_case`: `orderItems` is
 * `order_items`, the name `casing: "snake"` stores it under.
 *
 * @param table - Table name
 */
export function scopeResourceOf(table: string): string {
  return table
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

/**
 * Derive the catalog from a Manifest.
 *
 * Every store table is a resource ({@link scopeResourceOf}): its columns are its fields, the standard
 * actions are its actions, and `own` is its condition. Every flow `unit.name`
 * is a named action `name` of resource `unit`. Gate scopes are not read: a
 * scope cannot name itself into existence.
 *
 * @param manifest - Extracted Manifest
 */
export function scopeCatalogOf(manifest: Manifest): ScopeCatalog {
  const resources: Record<string, ScopeResource> = { ...BUILTIN_RESOURCES };
  const actionsOf = new Map<string, Set<string>>();
  for (const flowId of Object.keys(manifest.flows ?? {})) {
    const i = flowId.indexOf(".");
    if (i === -1) continue;
    const unit = flowId.slice(0, i);
    const set = actionsOf.get(unit) ?? new Set<string>();
    set.add(flowId.slice(i + 1));
    actionsOf.set(unit, set);
  }
  for (const [unit, set] of actionsOf) {
    resources[unit] = { actions: [...set, ...(resources[unit]?.actions ?? [])] };
  }
  for (const store of Object.values(manifest.stores ?? {})) {
    if (store.facet !== "sql") continue;
    for (const [table, def] of Object.entries(store.tables ?? {})) {
      const resource = scopeResourceOf(table);
      const named = resources[resource]?.actions ?? [];
      resources[resource] = {
        fields: Object.keys(def.columns ?? {}),
        actions: [...STANDARD_ACTIONS, ...named],
        conditions: ["own"],
      };
    }
  }
  return { resources, operator: [...OPERATOR_SCOPES, ...BUILTIN_OPERATOR] };
}

/** A scope as declared somewhere, with where and on which plane. */
export interface DeclaredScope {
  readonly scope: string;
  /** Where it was declared: `signal "orders.paid" grants`. */
  readonly where: string;
  /** Plane the declaration runs on. Omit to skip the plane rule. */
  readonly plane?: ScopePlane;
}

/** One thing wrong with a declared scope. */
export interface ScopeProblem {
  readonly kind: "invalid" | "unknown" | "plane";
  readonly scope: string;
  readonly where: string;
  /** Plain-language detail. */
  readonly detail: string;
  /** For `unknown`: which part of the scope is unknown. */
  readonly what?: "resource" | "field" | "action" | "condition" | "operator scope";
  /** For `unknown`: the unknown name. */
  readonly name?: string;
}

/**
 * Check declared scopes: grammar, plane rule, and (with a catalog) that every
 * resource, field, action, and condition exists. Returns every problem.
 *
 * @param declared - Scopes with where they were declared
 * @param catalog - What exists; omit to check grammar and plane only
 */
export function checkScopes(
  declared: readonly DeclaredScope[],
  catalog?: ScopeCatalog,
): ScopeProblem[] {
  const out: ScopeProblem[] = [];
  for (const d of declared) {
    const r = tryParseScope(d.scope);
    if (!r.ok) {
      out.push({ kind: "invalid", scope: d.scope, where: d.where, detail: r.message });
      continue;
    }
    const s = r.scope;
    if (d.plane !== undefined && d.plane !== s.plane) {
      out.push({
        kind: "plane",
        scope: d.scope,
        where: d.where,
        detail: `${s.plane} scope on the ${d.plane} plane`,
      });
      continue;
    }
    if (catalog === undefined) continue;
    const unknown = unknownPart(s, d.scope, catalog);
    if (unknown !== undefined) {
      out.push({
        kind: "unknown",
        scope: d.scope,
        where: d.where,
        detail: `unknown ${unknown.what} "${unknown.name}"`,
        ...unknown,
      });
    }
  }
  return out;
}

function unknownPart(
  s: Scope,
  raw: string,
  catalog: ScopeCatalog,
): { what: NonNullable<ScopeProblem["what"]>; name: string } | undefined {
  if (s.plane === "operator") {
    return s.name === "*" || catalog.operator.includes(raw)
      ? undefined
      : { what: "operator scope", name: raw };
  }
  const res = catalog.resources[s.resource];
  if (res === undefined) return { what: "resource", name: s.resource };
  if (s.field !== undefined && !(res.fields ?? []).includes(s.field)) {
    return { what: "field", name: s.field };
  }
  if (!res.actions.includes(s.action)) return { what: "action", name: s.action };
  if (s.condition !== undefined && !(res.conditions ?? []).includes(s.condition)) {
    return { what: "condition", name: s.condition };
  }
  return undefined;
}

/**
 * Throw for the first problem {@link checkScopes} finds.
 *
 * @param declared - Scopes with where they were declared
 * @param catalog - What exists; omit to check grammar and plane only
 * @throws OkeError OKE1400 (grammar), OKE1401 (unknown name), OKE1402 (plane)
 */
export function assertDeclaredScopes(
  declared: readonly DeclaredScope[],
  catalog?: ScopeCatalog,
): void {
  const p = checkScopes(declared, catalog)[0];
  if (p === undefined) return;
  if (p.kind === "invalid") {
    throwOke("SCOPE_INVALID", { scope: p.scope, where: p.where, reason: p.detail });
  }
  if (p.kind === "unknown") {
    throwOke("SCOPE_UNKNOWN", {
      scope: p.scope,
      where: p.where,
      what: p.what ?? "name",
      name: p.name ?? p.scope,
    });
  }
  throwOke("SCOPE_PLANE", { scope: p.scope, where: p.where, detail: p.detail });
}

/**
 * Plane rule for a scope set: operator scopes are refused on the user plane,
 * user scopes on the operator plane.
 *
 * @param plane - Plane the scopes will be held on
 * @param scopes - Scopes to place
 * @param where - Where they come from, for the error
 * @throws OkeError OKE1402
 */
export function assertScopePlane(
  plane: ScopePlane,
  scopes: Iterable<string>,
  where = "scopes",
): void {
  for (const scope of scopes) {
    if (scopePlane(scope) !== plane) {
      throwOke("SCOPE_PLANE", {
        scope,
        where,
        detail: `${scopePlane(scope)} scope on the ${plane} plane`,
      });
    }
  }
}

/**
 * Plane rule for a role: a role lives on one plane and is held only there.
 *
 * @param role - Role id and the plane it was made on
 * @param plane - Plane it is being assigned on
 * @throws OkeError OKE1402
 */
export function assertRolePlane(
  role: { readonly id: string; readonly plane: ScopePlane },
  plane: ScopePlane,
): void {
  if (role.plane !== plane) {
    throwOke("SCOPE_PLANE", {
      scope: role.id,
      where: `role "${role.id}"`,
      detail: `${role.plane} role on the ${plane} plane`,
    });
  }
}
