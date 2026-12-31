/**
 * `okengine/tables` — the engine's own tables as OKModel tables.
 *
 * Loaded only on demand: it imports `okmodel`, which the kernel and edge
 * graphs never do. An app spreads the groups it enables into its schema:
 *
 * ```ts
 * schema({ tables: [...okeTables, ...okeVaultTables, ...appTables], tenancy })
 * ```
 *
 * Every table is `global("engine state")`, so the app schema must configure
 * tenancy (OKModel refuses a `global` table in a schema with none).
 */
export { okeAuthTables } from "./auth.ts";
export { okeConsoleTables } from "./console.ts";
export { okeOauthTables } from "./oauth.ts";
export { okeTables } from "./core.ts";
export { okeTenantTables } from "./tenants.ts";
export { okeVaultTables } from "./vault.ts";
