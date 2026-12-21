/**
 * How a journal run and its entries are stored in `oke_journal_runs` and
 * `oke_journal_entries`, shared by the SQL driver and the OKModel store so both
 * read and write the same rows.
 *
 * Rows use the camel-case field names of the declared tables; the SQL driver
 * maps its snake-case result columns onto them with {@link runRowFromSql} and
 * {@link entryRowFromSql}.
 */
import type { JournalEntry, JournalRun, RunOrigin } from "../kernel/journal.ts";

/** One `oke_journal_runs` row. */
export interface RunRow {
  readonly id: string;
  readonly flow: string;
  readonly input: string | null;
  readonly status: string;
  /** Legacy JSON of the entries. New writes keep `[]`; entries live in their own rows. */
  readonly entries: string;
  readonly wakeAt: number | null;
  readonly error: string | null;
  readonly output: string | null;
  readonly lockedBy: string | null;
  readonly leaseExpiresAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly tenant: string | null;
  readonly leaseToken: number | null;
  readonly codeVersion: string | null;
  /** JSON of {@link JournalRun.origin}; `null` for an HTTP or call run. */
  readonly origin: string | null;
}

/** One `oke_journal_entries` row. */
export interface EntryRow {
  readonly runId: string;
  readonly seq: number;
  readonly kind: string;
  readonly name: string | null;
  readonly resource: string | null;
  readonly value: string | null;
  readonly at: number;
}

function numOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function textOrNull(v: unknown): string | null {
  return v === undefined || v === null ? null : String(v);
}

/**
 * A snake-case SQL result row as a {@link RunRow}.
 *
 * @param row - Result row of `oke_journal_runs`
 */
export function runRowFromSql(row: Record<string, unknown>): RunRow {
  return {
    id: String(row.id),
    flow: String(row.flow),
    input: textOrNull(row.input),
    status: String(row.status),
    entries: String(row.entries ?? "[]"),
    wakeAt: numOrNull(row.wake_at),
    error: textOrNull(row.error),
    output: textOrNull(row.output),
    lockedBy: textOrNull(row.locked_by),
    leaseExpiresAt: numOrNull(row.lease_expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    tenant: textOrNull(row.tenant),
    leaseToken: numOrNull(row.lease_token),
    codeVersion: textOrNull(row.code_version),
    origin: textOrNull(row.origin),
  };
}

/**
 * A snake-case SQL result row as an {@link EntryRow}.
 *
 * @param row - Result row of `oke_journal_entries`
 */
export function entryRowFromSql(row: Record<string, unknown>): EntryRow {
  return {
    runId: String(row.run_id),
    seq: Number(row.seq),
    kind: String(row.kind),
    name: textOrNull(row.name),
    resource: textOrNull(row.resource),
    value: textOrNull(row.value),
    at: Number(row.at),
  };
}

/**
 * The run a stored row describes. Entries come from the entry rows when the
 * caller passes them, else from the legacy JSON column.
 *
 * @param row - Stored header
 * @param entries - Entries loaded from `oke_journal_entries`, if any
 */
export function runFromRow(row: RunRow, entries?: readonly JournalEntry[]): JournalRun {
  const run: JournalRun = {
    id: row.id,
    flow: row.flow,
    input: row.input === null ? undefined : (JSON.parse(row.input) as unknown),
    status: row.status as JournalRun["status"],
    entries: entries === undefined ? (JSON.parse(row.entries) as JournalEntry[]) : [...entries],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.wakeAt !== null) run.wakeAt = row.wakeAt;
  if (row.error !== null) run.error = row.error;
  if (row.output !== null) run.output = JSON.parse(row.output) as unknown;
  if (row.lockedBy !== null) run.lockedBy = row.lockedBy;
  if (row.leaseExpiresAt !== null) run.leaseExpiresAt = row.leaseExpiresAt;
  if (row.tenant !== null && row.tenant.length > 0) run.tenant = row.tenant;
  if (row.leaseToken !== null) run.leaseToken = row.leaseToken;
  if (row.codeVersion !== null && row.codeVersion.length > 0) run.codeVersion = row.codeVersion;
  if (row.origin !== null && row.origin.length > 0) {
    run.origin = JSON.parse(row.origin) as RunOrigin;
  }
  return run;
}

/**
 * The header row of a run, with the run's entries as the legacy JSON column.
 *
 * @param run - Run snapshot
 */
export function runToRow(run: JournalRun): RunRow {
  return {
    id: run.id,
    flow: run.flow,
    input: run.input === undefined ? null : JSON.stringify(run.input),
    status: run.status,
    entries: JSON.stringify(run.entries),
    wakeAt: run.wakeAt ?? null,
    error: run.error ?? null,
    output: run.output === undefined ? null : JSON.stringify(run.output),
    lockedBy: run.lockedBy ?? null,
    leaseExpiresAt: run.leaseExpiresAt ?? null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    tenant: run.tenant ?? null,
    leaseToken: run.leaseToken ?? null,
    codeVersion: run.codeVersion ?? null,
    origin: run.origin === undefined ? null : JSON.stringify(run.origin),
  };
}

/**
 * The row of one entry.
 *
 * @param runId - Run id
 * @param seq - Zero-based position
 * @param entry - Journal entry
 */
export function entryToRow(runId: string, seq: number, entry: JournalEntry): EntryRow {
  if (entry.kind === "step") {
    return {
      runId,
      seq,
      kind: "step",
      name: entry.name,
      resource: null,
      value: JSON.stringify(entry.value ?? null),
      at: entry.at,
    };
  }
  if (entry.kind === "sleep") {
    return {
      runId,
      seq,
      kind: "sleep",
      name: entry.label,
      resource: entry.duration,
      value: JSON.stringify(entry.wakeAt),
      at: entry.at,
    };
  }
  return {
    runId,
    seq,
    kind: "effect",
    name: entry.effectKind,
    resource: entry.resource,
    value: JSON.stringify(entry.value ?? null),
    at: entry.at,
  };
}

/**
 * The entry a stored row describes.
 *
 * @param row - Stored entry
 */
export function entryFromRow(row: EntryRow): JournalEntry {
  const value = row.value === null ? null : JSON.parse(row.value);
  if (row.kind === "step") {
    return { kind: "step", name: row.name ?? "", value, at: row.at };
  }
  if (row.kind === "sleep") {
    return {
      kind: "sleep",
      label: row.name ?? "",
      duration: row.resource ?? "",
      wakeAt: Number(value),
      at: row.at,
    };
  }
  return {
    kind: "effect",
    effectKind: row.name ?? "",
    resource: row.resource ?? "",
    value,
    at: row.at,
  };
}

/**
 * True when two entries serialise the same, so a retried append is a no-op.
 *
 * @param a - Stored entry
 * @param b - Entry being written
 */
export function sameEntry(a: JournalEntry, b: JournalEntry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
