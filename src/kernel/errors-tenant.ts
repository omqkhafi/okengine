/**
 * OKE1810–1830 — kept off the Store-only `oke()` graph.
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
