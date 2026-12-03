/**
 * The OKModel client the engine-state stores run on, and the few helpers they
 * share. Loaded only when an app carries the engine tables in an OKModel
 * `store.sql`, so `okmodel` never joins the startup graph.
 */
import { OkmError } from "okmodel";
import type { connect } from "okmodel/pg/bun";

import type { okeTestSchema } from "../tables/test-helpers.ts";

type EngineSchema = ReturnType<typeof okeTestSchema>;
type EngineClient = ReturnType<typeof connect<EngineSchema>>;

/**
 * The tables the engine-state stores touch, typed from `okeTables`. The app's
 * own schema carries more, and a different tenancy key; none of it is read here.
 */
export type EngineDb = Pick<
  EngineClient,
  | "tx"
  | "watch"
  | "oke_journal_runs"
  | "oke_journal_entries"
  | "oke_idempotency"
  | "oke_signal_messages"
  | "oke_signal_writes"
  | "oke_crons"
  | "oke_instances"
  | "oke_kv"
  | "oke_runs"
  | "oke_channel_consent"
  | "oke_channel_bounce"
  | "oke_channel_receipt"
  | "oke_decision_labels"
  | "oke_decision_candidates"
  | "oke_decision_drift"
  | "oke_agent_run"
  | "oke_agent_event"
>;

/**
 * The client inside `db.tx(...)`. A caller that already holds a transaction
 * (the application's own) passes it to the writes that belong to one logical
 * step, so they commit or roll back with it.
 */
export type EngineTx = Parameters<Parameters<EngineClient["tx"]>[1]>[0];

/**
 * Run `work` in the caller's transaction, or in a fresh one when none is given.
 *
 * @param db - The engine client
 * @param tx - The caller's transaction, if any
 * @param work - The statements of one logical step
 */
export function inTx<T>(
  db: EngineDb,
  tx: EngineTx | undefined,
  work: (tx: EngineTx) => Promise<T>,
): Promise<T> {
  return tx === undefined ? mapped(() => db.tx(work)) : mapped(() => work(tx));
}

/**
 * `limit` for a read of every row. OKModel requires a limit on `find`; a table
 * the engine reads whole (the fleet census, a namespace's keys) passes this.
 */
export const ALL_ROWS = 2_147_483_647;

/**
 * Narrow the client `StoreRuntime.engineModel()` returns.
 *
 * @param client - The started OKModel client of the engine store
 */
export function engineDb(client: object): EngineDb {
  return client as EngineDb;
}

/**
 * True when the error is OKModel's unique-constraint violation.
 *
 * @param error - Caught value
 */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof OkmError && error.kind === "unique";
}

/**
 * Re-throw a database failure the way the engine's SQL drivers raise it.
 *
 * The store error map (`sqlErrorToFailure`) reads the SQLSTATE from `code`, so
 * an `OkmError` carries its `sqlstate` there and stays as the `cause`. Any
 * other error is returned unchanged.
 *
 * @param error - Caught value
 */
export function asDriverError(error: unknown): unknown {
  if (!(error instanceof OkmError) || error.sqlstate === undefined) return error;
  const mapped = new Error(error.message, { cause: error });
  return Object.assign(mapped, {
    code: error.sqlstate,
    ...(error.constraint !== undefined ? { constraint: error.constraint } : {}),
    ...(error.table !== undefined ? { table: error.table } : {}),
    ...(error.columns[0] !== undefined ? { column: error.columns[0] } : {}),
  });
}

/**
 * Run a client call and re-throw its failure through {@link asDriverError}.
 *
 * @param work - The OKModel call
 */
export async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw asDriverError(error);
  }
}
