/**
 * The OKModel client the engine-state stores run on, and the few helpers they
 * share. Loaded only when an app carries the engine tables in an OKModel
 * `store.sql`, so `okmodel` never joins the startup graph.
 */
import { OkmError } from "okmodel";
import { raw, trusted } from "okmodel/pg";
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
  | "connected"
  | "close"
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

/** The table handles of the engine client, or of a transaction on it. */
export type EngineTables = Omit<EngineDb, "tx" | "connected" | "close">;

/**
 * The handle for a step that is one statement: the caller's transaction when it
 * has one (the statement commits with it), else the client itself, so the
 * statement runs on its own with no BEGIN, COMMIT, or connection release around it.
 *
 * A step of several statements that must stand or fall together uses {@link inTx}.
 *
 * @param db - The engine client
 * @param tx - The caller's transaction, if any
 */
export function sole(db: EngineDb, tx: EngineTx | undefined): EngineTables {
  return tx ?? db;
}

/** Result row of a raw write that ends in `RETURNING 1 AS n`. */
class Touched {
  n = 0;
}

const trustedHandles = new WeakMap<object, object>();

/**
 * Run one raw write on a table handle and count the rows it touched. The
 * statement must end in `RETURNING 1 AS n`.
 *
 * OKModel's typed writes take no sub-select, no `SKIP LOCKED`, and no
 * `COALESCE(x, 0) + 1`; the statements that need them (a fenced insert, a lease
 * claim, a token bump) are the same single statements the 0.24 path sent. They
 * name the engine's own tables, so the tenant check does not apply.
 *
 * @param handle - A table handle of the client or of a transaction
 * @param source - A `fragment` template ending in `RETURNING 1 AS n`
 * @returns Rows touched
 */
export async function rawWrite(handle: object, source: unknown): Promise<number> {
  let allowed = trustedHandles.get(handle);
  if (allowed === undefined) {
    allowed = trusted(handle, "engine state: one statement on the engine's own tables");
    trustedHandles.set(handle, allowed);
  }
  const rows = await mapped(() => raw(allowed, Touched, "write", source));
  return rows.length;
}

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
 * True when the error is OKModel's `outcome_unknown`: a `COMMIT` was sent and the
 * connection was lost (OKM1401), or one write statement outside a transaction lost
 * its reply (OKM1402), or the check that settles a lost commit could not reach the
 * server (OKM1403). The write may or may not have landed. The caller has to look,
 * or send a statement that gives the same answer twice, before it treats the step
 * as failed or as done.
 *
 * @param error - Caught value
 */
export function isOutcomeUnknown(error: unknown): boolean {
  // `mapped` re-throws an error that carries a SQLSTATE (OKM1402 does) as a plain
  // error with the OKModel error as its cause.
  for (let e = error, depth = 0; e !== undefined && depth < 3; depth++) {
    if (e instanceof OkmError && e.kind === "outcome_unknown") return true;
    e = e instanceof Error ? (e.cause as unknown) : undefined;
  }
  return false;
}

/**
 * Run a single write whose answer is the same when it runs twice (a fenced update,
 * an upsert, a delete by token), and send it once more if its reply was lost.
 *
 * The first send may have landed; the second then finds the row as the first left it.
 * Never use this on a statement that adds to what is there (`attempts + 1`, a plain insert).
 *
 * @param work - The OKModel call
 * @param onResend - Called when the call is sent a second time
 */
export async function resend<T>(work: () => Promise<T>, onResend?: () => void): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!isOutcomeUnknown(error)) throw error;
    onResend?.();
    return work();
  }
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

/**
 * A value as a JSONB cell takes it: what `JSON.stringify` keeps of it, so a `Date` is its ISO
 * string and a `Map` is `{}`. A JSON `null` goes in as an object that serialises to `null`,
 * because a bare `null` is SQL `NULL`. A value with no JSON form stays `undefined`, and a
 * `NOT NULL` column refuses it with 23502.
 *
 * @param value - Value to store
 * @param replacer - `JSON.stringify` replacer
 */
export function jsonbCell(value: unknown, replacer?: (key: string, value: unknown) => unknown) {
  const text = JSON.stringify(value, replacer) as string | undefined;
  if (text === undefined) return undefined as never;
  return (JSON.parse(text) ?? { toJSON: () => null }) as never;
}
