/**
 * Which OKModel `store.sql` carries the engine's own tables.
 *
 * The check reads table names only, so the kernel and edge graphs never
 * import `okmodel`. The engine takes its client from the one store whose schema
 * carries every engine table; `okengine/tables` (`okeTables`) declares them.
 */
import { CONSOLE_SCHEMA, ENGINE_SCHEMA } from "../../drivers/engine-schema.ts";
import type { OkModelSchemaLike } from "./okmodel-schema.ts";

/**
 * Every table of `okeTables`: the engine's state stores use the fleet census,
 * durable KV, the channel ledger, decision labels, agent runs, the runs driver,
 * the durable-run journal, idempotency, the clock's cron leases, and the signal
 * queue.
 * A schema that declares all of them carries the engine; one that declares only
 * some does not, so a store never has half of the engine's tables.
 */
export const ENGINE_STATE_TABLES = [
  "oke_journal_runs",
  "oke_journal_entries",
  "oke_idempotency",
  "oke_signal_messages",
  "oke_signal_writes",
  "oke_crons",
  "oke_instances",
  "oke_kv",
  "oke_runs",
  "oke_channel_consent",
  "oke_channel_bounce",
  "oke_channel_receipt",
  "oke_decision_labels",
  "oke_decision_candidates",
  "oke_decision_drift",
  "oke_agent_run",
  "oke_agent_event",
] as const;

/**
 * Tables of the other `okengine/tables` groups, by group. They are engine
 * tables like {@link ENGINE_STATE_TABLES} (the Manifest keeps them apart from
 * the application's), but a schema carries them only when the app enables the
 * element that uses them: `okeVaultTables` with the built-in vault,
 * `okeAuthTables` with built-in auth, `okeConsoleTables` with the Console,
 * `audit()` (`okengine/audit`) with the audit log.
 */
export const ENGINE_OPTIONAL_TABLES = {
  vault: [
    "oke_vault_secrets",
    "oke_vault_keys",
    "oke_vault_audit",
    "oke_vault_master",
    "oke_vault_status",
  ],
  auth: [
    "oke_api_keys",
    "oke_identities",
    "oke_credentials",
    "oke_sessions",
    "oke_refresh_tokens",
    "oke_verifications",
    "oke_two_factor",
    "oke_passkeys",
  ],
  oauth: [
    "oke_oauth_signing_keys",
    "oke_oauth_auth_codes",
    "oke_oauth_access_tokens",
    "oke_oauth_refresh_tokens",
    "oke_oauth_consents",
  ],
  audit: ["oke_audit"],
  console: [
    "oke_operators",
    "oke_operator_credentials",
    "oke_operator_sso_links",
    "oke_operator_roles",
    "oke_operator_sessions",
    "oke_operator_refresh_tokens",
  ],
} as const;

/** Name of every table `okengine/tables` declares. The app's client types leave these out. */
export type EngineTableName =
  | (typeof ENGINE_STATE_TABLES)[number]
  | (typeof ENGINE_OPTIONAL_TABLES)[keyof typeof ENGINE_OPTIONAL_TABLES][number];

const ENGINE_TABLE_NAMES: ReadonlySet<string> = new Set<string>([
  ...ENGINE_STATE_TABLES,
  ...Object.values(ENGINE_OPTIONAL_TABLES).flat(),
]);

/**
 * True for a table that `okengine/tables` declares.
 *
 * @param name - Table name
 */
export function isEngineTable(name: string): boolean {
  return ENGINE_TABLE_NAMES.has(name);
}

/**
 * The PostgreSQL schema an engine table lives in.
 *
 * @param name - Table name
 * @returns `oke_console` for a Console table, `oke` for any other engine table, `undefined`
 *   for an application table
 */
export function engineTableSchema(name: string): string | undefined {
  if (!isEngineTable(name)) return undefined;
  return (ENGINE_OPTIONAL_TABLES.console as readonly string[]).includes(name)
    ? CONSOLE_SCHEMA
    : ENGINE_SCHEMA;
}

/** More than one OKModel store carries the engine tables, so the engine cannot pick one. */
export class EngineStateSelectionError extends Error {
  /** Names of the `store.sql` declarations that carry the engine tables. */
  readonly stores: readonly string[];

  /**
   * @param stores - Every OKModel store that carries the engine tables
   */
  constructor(stores: readonly string[]) {
    super(
      `oke store: sql stores ${stores.map((name) => `"${name}"`).join(", ")} all carry the engine tables ` +
        `(okeTables from "okengine/tables"). Keep them in one store.sql schema; the engine state lives in that one.`,
    );
    this.name = "EngineStateSelectionError";
    this.stores = stores;
  }
}

/**
 * True when the schema declares every engine-state table.
 *
 * @param schema - An OKModel `schema()` result
 */
export function carriesEngineTables(schema: OkModelSchemaLike): boolean {
  const names = new Set<string>();
  for (const table of schema.tables) {
    const name = (table as { readonly name?: unknown } | null)?.name;
    if (typeof name === "string") names.add(name);
  }
  return ENGINE_STATE_TABLES.every((table) => names.has(table));
}

/**
 * The one OKModel store that carries the engine tables.
 *
 * @param stores - Declared OKModel-schema stores, in declaration order
 * @returns Its name, or `undefined` when none carries them
 * @throws {@link EngineStateSelectionError} when more than one does
 */
export function selectEngineStore(
  stores: ReadonlyArray<{ readonly name: string; readonly schema: OkModelSchemaLike }>,
): string | undefined {
  const carrying = stores.filter((store) => carriesEngineTables(store.schema)).map((s) => s.name);
  if (carrying.length > 1) throw new EngineStateSelectionError(carrying);
  return carrying[0];
}
