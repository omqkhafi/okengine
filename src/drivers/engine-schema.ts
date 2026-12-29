/**
 * The PostgreSQL schemas the engine's own tables live in.
 *
 * No imports: the drivers, the kernel stores and `okengine/tables` all read these. Every
 * hand-written statement names the schema, never `search_path`, which differs per login and
 * per pooler.
 */

/** Schema of the engine's tables (`okeTables`, `okeVaultTables`, `okeAuthTables`). */
export const ENGINE_SCHEMA = "oke";

/** Schema of the Console's operator tables (`okeConsoleTables`). */
export const CONSOLE_SCHEMA = "oke_console";

/**
 * An engine table's qualified name, as a statement or {@link requireEngineTables} takes it.
 *
 * @param table - Table name (`oke_kv`)
 */
export function engineRef(table: string): string {
  return `${ENGINE_SCHEMA}.${table}`;
}
