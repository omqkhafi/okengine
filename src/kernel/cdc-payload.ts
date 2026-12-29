/**
 * CDC flow payload — `{ table, op, key }`, from the OKModel change feed.
 */

/** What happened to the row: the op of the OKModel change feed. */
export type CdcOp = "insert" | "update" | "delete" | "truncate";

/**
 * Payload for a CDC invocation. It names the row; it does not carry it. The Flow
 * reads the row itself, so it always sees the row as it is now, and a change
 * that is old by the time the job runs is not acted on as if it were current.
 * A `truncate` has an empty `key`.
 */
export interface CdcPayload {
  readonly table: string;
  readonly op: CdcOp;
  /** Primary key of the row, by the table's field names. */
  readonly key: Readonly<Record<string, unknown>>;
}
