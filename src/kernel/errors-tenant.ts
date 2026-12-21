/**
 * OKE1810–1853 — kept off the Store-only `oke()` graph.
 *
 * Tenant KV/vault and membership failures. Loaded via computed
 * `import.meta.require` from {@link throwOke} / {@link lookupOkeError}.
 */

import type { OkeErrorDefinition } from "./errors.ts";

/** Tenant-scoped op ran with no resolved `fx.tenant.id`. */
export const TENANT_REQUIRED: OkeErrorDefinition = {
  code: 1810,
  domain: "mcp_tenancy",
  cause: "This operation needs a tenant, but none is resolved for this request.",
  fix: "Call fx.auth.switchTenant(id), send a signed tid claim, or pass the tenant header.",
};

/** Client-supplied tenant id is not a real membership. */
export const TENANT_NOT_MEMBER: OkeErrorDefinition = {
  code: 1820,
  domain: "mcp_tenancy",
  cause: 'The caller is not a member of tenant "{tenant}".',
  fix: "Pick a tenant from fx.auth.listTenants() or add the user as a member.",
};

/** Worker or Clock job reached tenant tables with no tenant. */
export const TENANT_JOB_REQUIRED: OkeErrorDefinition = {
  code: 1840,
  domain: "mcp_tenancy",
  cause: 'The {surface} job "{handler}" has no tenant and touched the tenant table "{table}".',
  fix: "Emit from a tenant request, use a per-tenant clock, or touch only global tables. Set flow({ tenantScoped: false }) for work that is global on purpose.",
};

/** Tenant role mapped an invented or operator-plane scope. */
export const TENANT_UNKNOWN_SCOPE: OkeErrorDefinition = {
  code: 1830,
  domain: "mcp_tenancy",
  cause: 'Tenant role scope "{scope}" is not a declared application scope.',
  fix: "Use a name from this app's Manifest catalog (never console:*).",
};

/**
 * `unscoped(reason)` in a flow that runs as a user: a compile error, and the same
 * code from the run-time guard when the compiler was bypassed.
 */
export const TENANT_UNSCOPED_REFUSED: OkeErrorDefinition = {
  code: 1850,
  domain: "mcp_tenancy",
  cause: "{where} calls unscoped() in code that runs as a user ({surface}).",
  fix: 'Query fx.store(db), which is already inside the caller\'s tenant. Cross-tenant work goes in a Signal worker, a Clock job, a CDC flow, or a flow({ plane: "operator" }), with unscoped("reason").',
};

/** `unscoped()` with no reason, or an empty one. */
export const TENANT_UNSCOPED_REASON: OkeErrorDefinition = {
  code: 1851,
  domain: "mcp_tenancy",
  cause: "{where} calls unscoped() without a reason.",
  fix: 'Pass a literal reason: unscoped("rebuild search index"). It goes to the run record and the Manifest.',
};

/**
 * `trusted(client, reason)` in a flow that runs as a user. A separate code from
 * OKE1850: the author wrote `trusted`, and the fix is different (there is no
 * user-facing way to run raw SQL without a tenant predicate).
 */
export const TENANT_TRUSTED_REFUSED: OkeErrorDefinition = {
  code: 1852,
  domain: "mcp_tenancy",
  cause: "{where} calls trusted() in code that runs as a user ({surface}).",
  fix: 'trusted() lifts the tenant check on raw SQL. Use the typed client fx.store(db), which is already inside the caller\'s tenant. Raw SQL without a tenant predicate goes in a Signal worker, a Clock job, a CDC flow, or a flow({ plane: "operator" }), with trusted(client, "reason").',
};

/** `trusted()` with no reason, or an empty or non-literal one. */
export const TENANT_TRUSTED_REASON: OkeErrorDefinition = {
  code: 1853,
  domain: "mcp_tenancy",
  cause: "{where} calls trusted() without a literal reason.",
  fix: 'Pass a literal reason: trusted(client, "backfill search column"). It goes to the run record and the Manifest.',
};
