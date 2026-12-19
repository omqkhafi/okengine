/**
 * Shared pieces of the engine table declarations.
 *
 * Only `okengine/tables` imports this file. It is the one place that loads
 * `okmodel`, so nothing on the kernel or edge graph reaches the ORM.
 */
import { t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

/**
 * Table option every engine table carries. Engine state is global: rows that
 * belong to a tenant keep a plain `tenant` text column, never the schema's key.
 */
export const ENGINE_TABLE = {
  tenancy: global("engine state"),
  // The runtime (`oke_app`) reads and writes engine state and nothing else; it never owns a table.
  grants: { app: "write" },
} as const;

/** Epoch-millisecond column. The engine stores times as `BIGINT` numbers. */
export const ms = () => t.bigint({ as: "number" });

/** `clock_timestamp()` in epoch milliseconds, the database clock default. */
export const DB_CLOCK_MS = "((extract(epoch from clock_timestamp()) * 1000)::bigint)";
