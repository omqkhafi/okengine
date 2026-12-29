/**
 * Applying `oke.config.ts` and cross-declaration checks to the manifest.
 *
 * @module
 */

import type { Manifest } from "../../manifest/types.ts";
import { type AstNode, type Literal } from "../effects-infer.ts";
import { isModelStore } from "../okmodel-store.ts";
import type { ProjectScope } from "./types.ts";
import { objectProp, boolProp } from "./ast.ts";

export function applyOkeTenantConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  const gate = objectProp(opts, "gate");
  const auth = objectProp(gate, "auth");
  const tenant = objectProp(auth, "tenant");
  if (!tenant) return;
  if (tenant.type === "Literal" && (tenant as Literal).value === true) {
    scope.tenancy = {
      ...scope.tenancy,
      enabled: true,
      isolation: scope.tenancy?.isolation ?? "row",
      membershipRequired: false,
    };
    return;
  }
  if (tenant.type === "ObjectExpression") {
    scope.tenancy = {
      ...scope.tenancy,
      enabled: true,
      isolation: scope.tenancy?.isolation ?? "row",
      membershipRequired: boolProp(tenant, "required") === true,
    };
  }
}

export function applyTenancyDefaults(manifest: Manifest): void {
  if (manifest.tenancy?.enabled !== true) return;
  for (const flow of Object.values(manifest.flows ?? {})) {
    if (flow.tenantScoped === undefined) flow.tenantScoped = true;
  }
  for (const store of Object.values(manifest.stores ?? {})) {
    if (store.facet === "kv" && store.tenantScoped === undefined) store.tenantScoped = true;
  }
  for (const secret of Object.values(manifest.vault ?? {})) {
    if (secret.perTenant === undefined) secret.perTenant = true;
  }
}

/**
 * Copy a Signal's or Clock's declared grants onto the flows that handle it.
 * A flow's Manifest trigger holds a clock's schedule, not its name, so clocks
 * on the same schedule are matched together (their grants are listed once).
 */
export function applyHandlerGrants(manifest: Manifest): void {
  const clocks = Object.values(manifest.clocks ?? {});
  for (const flow of Object.values(manifest.flows ?? {})) {
    const t = flow.trigger;
    if (!t) continue;
    let grants: readonly string[] | undefined;
    if (t.signal !== undefined) grants = manifest.signals?.[t.signal]?.grants;
    else if (t.cdc !== undefined) grants = t.cdc.grants;
    else if (t.cron !== undefined || t.every !== undefined) {
      const matched = clocks.filter((c) =>
        t.cron !== undefined ? c.cron === t.cron : c.every === t.every,
      );
      const all = [...new Set(matched.flatMap((c) => c.grants ?? []))];
      if (all.length > 0) grants = all;
    }
    if (grants !== undefined) flow.grants = [...grants];
  }
}

export function assertTenantSafeSchema(manifest: Manifest): void {
  if (manifest.tenancy?.enabled !== true) return;
  for (const [storeName, store] of Object.entries(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: tenancy is declared on the schema and
    // enforced when it is built, so the Manifest holds no RLS policies to read.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      if (table.tenantScoped === false) continue;
      const policies = Object.values(table.policies ?? {});
      const hasTenant = policies.some(
        (p) =>
          (typeof p.using === "string" && p.using.includes("oke.tenant()")) ||
          (typeof p.withCheck === "string" && p.withCheck.includes("oke.tenant()")),
      );
      if (!hasTenant) {
        throw new Error(
          `extract: table "${storeName}.${tableName}" needs store.schema.policy.tenant(...) or store.schema.unscoped() when gate.auth.tenant is on`,
        );
      }
    }
  }
}

export function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = record[key]!;
  }
  return out;
}

/**
 * Deep subset match — every key/value in `expected` appears in `actual`.
 *
 * @param actual - Extracted value
 * @param expected - Spec excerpt (or golden subset)
 */
export function deepMatch(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== "object") {
    return Object.is(actual, expected);
  }
  if (actual === null || typeof actual !== "object") return false;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    if (expected.length !== actual.length) return false;
    return expected.every((item, i) => deepMatch(actual[i], item));
  }
  const expObj = expected as Record<string, unknown>;
  const actObj = actual as Record<string, unknown>;
  for (const key of Object.keys(expObj)) {
    if (!(key in actObj)) return false;
    if (!deepMatch(actObj[key], expObj[key])) return false;
  }
  return true;
}
