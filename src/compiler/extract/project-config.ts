/**
 * Applying `oke.config.ts` and cross-declaration checks to the manifest.
 *
 * @module
 */

import { SearchConfigError } from "../../elements/store/search-errors.ts";
import type { DeclaredColumn, Manifest } from "../../manifest/types.ts";
import { identifierName, stringArg, type AstNode, type Literal } from "../effects-infer.ts";
import { isModelStore } from "../okmodel-store.ts";
import type { ProjectScope } from "./types.ts";
import { objectProp, boolProp, numberProp } from "./ast.ts";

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
 * Stamp project default for field `.embed()` from
 * `oke({ store: { search: { embed: { model, dims } } } })`.
 *
 * @param opts - `oke({…})` options object
 * @param scope - Project scope
 */
export function applyOkeStoreSearchConfig(opts: AstNode | undefined, scope: ProjectScope): void {
  const store = objectProp(opts, "store");
  const search = objectProp(store, "search");
  const embed = objectProp(search, "embed");
  if (!embed) return;
  const dims = numberProp(embed, "dims");
  if (dims === undefined || !(Number.isInteger(dims) && dims > 0)) {
    throw new Error(
      `extract: oke({ store: { search: { embed } } }) requires dims: positive integer`,
    );
  }
  const modelNode = objectProp(embed, "model");
  let model: string | undefined = stringArg(modelNode);
  if (!model && modelNode) {
    const bindingName = identifierName(modelNode);
    if (bindingName) {
      const binding = scope.bindings.get(bindingName);
      model = binding?.ref ?? bindingName;
    } else if (modelNode.type === "MemberExpression") {
      const prop = identifierName((modelNode as AstNode & { property: AstNode }).property);
      if (prop === "name") {
        const obj = (modelNode as AstNode & { object: AstNode }).object;
        const objName = identifierName(obj);
        if (objName) {
          const binding = scope.bindings.get(objName);
          model = binding?.ref ?? objName;
        }
      }
    }
  }
  if (!model) {
    throw new Error(
      `extract: oke({ store: { search: { embed } } }) requires model (ai.model handle or name string)`,
    );
  }
  scope.store = {
    ...scope.store,
    search: { embed: { model, dims } },
  };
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

/**
 * Inherit `oke({ store: { search: { embed } } })` onto every column that
 * called `.embed()`, then stamp concrete `{ model, dims }` on the Manifest.
 * Per-field values win when set.
 */
export function resolveSearchEmbedDefaults(manifest: Manifest): void {
  const project = manifest.store?.search?.embed;
  for (const store of Object.values(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: facts carry no search declarations.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      for (const [colName, col] of Object.entries(table.columns ?? {})) {
        if (!col || typeof col !== "object") continue;
        const declared = col as DeclaredColumn;
        // `embed: {}` is stamped when `.embed()` was called with no options.
        if (declared.embed === undefined) continue;
        const model = declared.embed.model ?? project?.model;
        const dims = declared.embed.dims ?? project?.dims;
        if (!model || dims === undefined || !(Number.isInteger(dims) && dims > 0)) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() needs model and dims — set oke({ store: { search: { embed: { model, dims } } } }) or pass them on .embed({ model, dims })`,
          );
        }
        declared.embed = { model, dims };
      }
    }
  }
}

/**
 * Fail-loud hybrid-search config: `.embed()` requires an `ai` element;
 * `.embed()` without `searchable` is already rejected in parseFieldChain.
 * Call after {@link resolveSearchEmbedDefaults} so columns carry concrete dims.
 */
export function assertSearchConfig(manifest: Manifest): void {
  const hasAi =
    manifest.ai !== undefined &&
    (Object.keys(manifest.ai.models ?? {}).length > 0 ||
      Object.keys(manifest.ai.prompts ?? {}).length > 0 ||
      Object.keys(manifest.ai.agents ?? {}).length > 0);
  for (const store of Object.values(manifest.stores ?? {})) {
    // OKModel stores are skipped on purpose: facts carry no search declarations.
    if (store.facet !== "sql" || !store.tables || isModelStore(store)) continue;
    for (const [tableName, table] of Object.entries(store.tables)) {
      for (const [colName, col] of Object.entries(table.columns ?? {})) {
        if (!col || typeof col !== "object") continue;
        const declared = col as DeclaredColumn;
        if (declared.embed && !hasAi) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() requires a configured ai element (ai.model / ai.embed). Remove .embed() for BM25-only search, or declare an embedding model.`,
          );
        }
        if (declared.embed && !declared.searchable) {
          throw new SearchConfigError(
            tableName,
            colName,
            `.embed() requires a prior .searchable() on the same field`,
          );
        }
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
