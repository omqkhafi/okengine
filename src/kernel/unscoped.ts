/**
 * The `unscoped(reason)` rule — one place for the compiler and the run-time guard.
 *
 * `trusted(client, reason)` (okmodel/pg) is the same escape for raw SQL: it lifts the
 * tenant check OKModel puts on `raw()`. It follows the same rule with its own codes,
 * OKE1852 (refused) and OKE1853 (no reason), because the message has to name the
 * function the author wrote.
 *
 * `unscoped(reason)` reads across tenants. It belongs to code that does not run as a
 * user: Signal workers, Clock jobs, CDC flows (Principal kind `system`) and operator
 * (Console) flows (kind `operator`). It is refused in a flow or route that runs as a
 * user or a service key, with OKE1850, and it needs a literal reason, OKE1851.
 *
 * Pure: no imports from the kernel runtime, so the compiler can use it. The error
 * text is the registered definition in `errors-tenant.ts`; this file only decides
 * and formats.
 */

import {
  TENANT_TRUSTED_REASON,
  TENANT_TRUSTED_REFUSED,
  TENANT_UNSCOPED_REASON,
  TENANT_UNSCOPED_REFUSED,
} from "./errors-tenant.ts";

/** Principal kinds that may call `unscoped(reason)`. */
export function principalMayUnscope(kind: "user" | "service" | "system" | "operator"): boolean {
  return kind === "system" || kind === "operator";
}

/** What the compiler knows about a flow's trigger and plane. */
export interface UnscopeFlowFacts {
  readonly trigger?: {
    readonly http?: unknown;
    readonly mcp?: unknown;
    readonly signal?: unknown;
    readonly cron?: unknown;
    readonly every?: unknown;
    readonly cdc?: unknown;
  };
  readonly plane?: "user" | "operator";
}

/**
 * Where a flow runs as, from its declaration.
 *
 * Allowed: a Signal, Clock (`cron`, `every`) or CDC trigger, or `plane: "operator"`.
 * Refused: HTTP, MCP, and a flow with no trigger (`call` only), which any user flow
 * can reach and so runs as that user.
 *
 * @param flow - Trigger and plane as extracted
 * @returns The refused surface name, or `null` when the flow may use `unscoped()`
 */
export function userFacingSurface(flow: UnscopeFlowFacts): string | null {
  if (flow.plane === "operator") return null;
  const trigger = flow.trigger ?? {};
  if (trigger.signal !== undefined || trigger.cdc !== undefined) return null;
  if (trigger.cron !== undefined || trigger.every !== undefined) return null;
  if (trigger.mcp !== undefined) return "mcp";
  if (trigger.http !== undefined) return "http";
  return "call";
}

function fill(template: string, params: Readonly<Record<string, string>>): string {
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => params[key] ?? `{${key}}`);
}

/**
 * The compile-time message for a refused `unscoped()` call, in the shape of every
 * OKE message (`OKE1850  cause\n → fix`). Names the flow and the call site.
 *
 * @param code - 1850 (user-facing flow) or 1851 (no reason)
 * @param where - `flow "<name>" (<file>:<line>)`
 * @param surface - Refused surface (`http`, `mcp`, `call`); ignored for 1851
 */
export function unscopedCompileMessage(code: 1850 | 1851, where: string, surface: string): string {
  const def = code === 1850 ? TENANT_UNSCOPED_REFUSED : TENANT_UNSCOPED_REASON;
  const params = { where, surface };
  return `OKE${String(code)}: ${fill(def.cause, params)} ${fill(def.fix, params)}`;
}

/**
 * The compile-time message for a refused `trusted()` call (`OKE1852` user-facing flow,
 * `OKE1853` no reason). Same shape as {@link unscopedCompileMessage}.
 *
 * @param code - 1852 or 1853
 * @param where - `Flow "<name>" (<file>:<line>)`
 * @param surface - Refused surface (`http`, `mcp`, `call`); ignored for 1853
 */
export function trustedCompileMessage(code: 1852 | 1853, where: string, surface: string): string {
  const def = code === 1852 ? TENANT_TRUSTED_REFUSED : TENANT_TRUSTED_REASON;
  const params = { where, surface };
  return `OKE${String(code)}: ${fill(def.cause, params)} ${fill(def.fix, params)}`;
}
