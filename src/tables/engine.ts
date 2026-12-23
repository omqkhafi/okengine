/**
 * Shared pieces of the engine table declarations.
 *
 * Only `okengine/tables` imports this file. It is the one place that loads
 * `okmodel`, so nothing on the kernel or edge graph reaches the ORM.
 */
import { t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

/** What the runtime login (`oke_app`) may do on a table: a preset, or the privileges by name. */
export type AppGrant = "read" | "write" | readonly ("select" | "insert" | "update" | "delete")[];

/**
 * Table options every engine table carries.
 *
 * Engine state is global: rows that belong to a tenant keep a plain `tenant` text column, never
 * the schema's key. `app` is what `oke_app` really does to the table at runtime, read off the
 * code that touches it; `[]` would mean the runtime never touches it. The Console data login
 * (`oke_console`) is a member of `oke_app` and takes these rights as they are, so a table the
 * runtime uses declares no grant for it (see "Grants" in the engine tables doc).
 *
 * @param app - The app role's grant
 */
export const engineTable = (app: AppGrant) =>
  ({ tenancy: global("engine state"), grants: { app } }) as const;

/**
 * Table options of a table only the Console touches: `oke_app` gets nothing, `oke_console` gets
 * what the Console does to it. The `console` key is the `roles.console` entry of `okmodel.config.ts`
 * (every starter declares it; a config without it fails OKM1910).
 *
 * @param console - The Console login's grant
 */
export const consoleOnlyTable = (console: AppGrant) =>
  ({ tenancy: global("engine state"), grants: { app: [], console } }) as const;

/**
 * Table options of a vault table: `oke_app` and `oke_console` get nothing, and the vault login
 * (`oke_vault`, `VAULT_DATABASE_URL`) gets what the built-in vault does to it. The `vault` key is
 * the `roles.vault` entry of `okmodel.config.ts` (every starter declares it; a config without it
 * fails OKM1910).
 *
 * @param vault - The vault login's grant
 */
export const vaultOnlyTable = (vault: AppGrant) =>
  ({ tenancy: global("engine state"), grants: { app: [], vault } }) as const;

/** Epoch-millisecond column. The engine stores times as `BIGINT` numbers. */
export const ms = () => t.bigint({ as: "number" });

/** `clock_timestamp()` in epoch milliseconds, the database clock default. */
export const DB_CLOCK_MS = "((extract(epoch from clock_timestamp()) * 1000)::bigint)";
