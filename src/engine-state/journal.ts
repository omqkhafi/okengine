/**
 * Durable-run journal on the OKModel client — `oke_journal_runs`,
 * `oke_journal_entries`. Same rows and same lease, fencing and reclaim rules as
 * the `postgres` driver in `drivers/journal-postgres.ts`.
 *
 * Run leases are claimed with `find({ lock: Lock.update, wait: Wait.skip })`, so a
 * second worker skips a run another one is claiming. Every header or entry
 * write of a leased run carries the lease token in its `where` (or in a
 * `lock: Lock.share` read of the header, for entries); a holder whose lease was
 * reclaimed finds no row and gets `JOURNAL_STALE_LEASE`.
 *
 * `put`, `appendEntry` and `updateEntry` take an optional OKModel `tx`, so the
 * application can write a journal entry and its own rows in one transaction.
 */
import { fragment, gt, inList, lte, or } from "okmodel/pg";
import { Lock, Wait } from "okmodel/pg/lock";

import {
  entryFromRow,
  entryToRow,
  runFromRow,
  runToRow,
  sameEntry,
  type EntryRow,
  type RunRow,
} from "../drivers/journal-rows.ts";
import { throwOke } from "../kernel/errors.ts";
import {
  JOURNAL_DEFAULT_LEASE_MS,
  type JournalEntry,
  type JournalLeaseStore,
  type JournalRun,
  type JournalStore,
  type JournalWriteFence,
} from "../kernel/journal.ts";
import { createModelAgentEventStore } from "./agent-events.ts";
import {
  ALL_ROWS,
  inTx,
  isOutcomeUnknown,
  mapped,
  rawWrite,
  sole,
  type EngineDb,
  type EngineTables,
  type EngineTx,
} from "./db.ts";
import { createModelDecisionLabelStore } from "./decision-labels.ts";
import { createModelIdempotencyStore, type ModelIdempotencyStore } from "./idempotency.ts";

/** Entry rows are inserted this many to a statement. */
const ENTRY_CHUNK = 500;

/** Journal store over the engine client, with writes that can join the caller's transaction. */
export type ModelJournalStore = JournalStore &
  JournalLeaseStore & {
    /** Bytes written for entry rows plus header entry payloads. */
    readonly writeBytes: number;
    readonly idempotency: ModelIdempotencyStore;
    put(run: JournalRun, fence?: JournalWriteFence, tx?: EngineTx): Promise<void>;
    appendEntry(
      runId: string,
      seq: number,
      entry: JournalEntry,
      fence?: JournalWriteFence,
      tx?: EngineTx,
    ): Promise<void>;
    updateEntry(
      runId: string,
      seq: number,
      entry: JournalEntry,
      fence: JournalWriteFence,
      tx?: EngineTx,
    ): Promise<void>;
    renewLeaseExpiry(runId: string, expiresAt: number, fence: JournalWriteFence): Promise<boolean>;
    close(): Promise<void>;
  };

/** The header columns every write sets, in the order the old statements did. */
function headerSet(row: RunRow, entries: string, leaseToken: number | null) {
  return {
    flow: row.flow,
    input: row.input,
    status: row.status,
    entries,
    wakeAt: row.wakeAt,
    error: row.error,
    output: row.output,
    lockedBy: row.lockedBy,
    leaseExpiresAt: row.leaseExpiresAt,
    updatedAt: row.updatedAt,
    tenant: row.tenant,
    leaseToken,
    codeVersion: row.codeVersion,
  };
}

/** The run a caller's fence still holds: same holder, same token, lease not expired. */
const fenceWhere = (runId: string, fence: JournalWriteFence) => ({
  id: runId,
  lockedBy: fence.lockedBy,
  leaseToken: fence.leaseToken,
  leaseExpiresAt: gt(fence.now),
});

/** Claimable: unlocked, the same holder renewing, or a lapsed lease. */
const claimWhere = (runId: string, instanceId: string, now: number) =>
  or([
    { id: runId, lockedBy: null },
    { id: runId, lockedBy: instanceId },
    { id: runId, leaseExpiresAt: lte(now) },
  ]);

const entryValues = (row: EntryRow) => ({
  kind: row.kind,
  name: row.name,
  resource: row.resource,
  value: row.value,
  at: row.at,
});

/** The header insert, or the rewrite of an existing one. `created_at` and a higher `lease_token` stay. */
const upsertHeader = (handle: EngineTables, row: RunRow) =>
  rawWrite(
    handle.oke_journal_runs,
    fragment`INSERT INTO oke.oke_journal_runs (id, flow, input, status, entries, wake_at, error, output, locked_by, lease_expires_at, created_at, updated_at, tenant, lease_token, code_version, origin) VALUES (${row.id}, ${row.flow}, ${row.input}, ${row.status}, ${row.entries}, ${row.wakeAt}, ${row.error}, ${row.output}, ${row.lockedBy}, ${row.leaseExpiresAt}, ${row.createdAt}, ${row.updatedAt}, ${row.tenant}, ${row.leaseToken}, ${row.codeVersion}, ${row.origin}) ON CONFLICT (id) DO UPDATE SET flow = EXCLUDED.flow, input = EXCLUDED.input, status = EXCLUDED.status, entries = EXCLUDED.entries, wake_at = EXCLUDED.wake_at, error = EXCLUDED.error, output = EXCLUDED.output, locked_by = EXCLUDED.locked_by, lease_expires_at = EXCLUDED.lease_expires_at, updated_at = EXCLUDED.updated_at, tenant = EXCLUDED.tenant, lease_token = GREATEST(COALESCE(oke_journal_runs.lease_token, 0), COALESCE(EXCLUDED.lease_token, 0)), code_version = EXCLUDED.code_version RETURNING 1 AS n`,
  );

/** The entry insert, taken only while the caller's fence still holds (share lock on the header). */
const insertEntryFenced = (handle: EngineTables, row: EntryRow, fence: JournalWriteFence) =>
  rawWrite(
    handle.oke_journal_entries,
    fragment`INSERT INTO oke.oke_journal_entries (run_id, seq, kind, name, resource, value, at) SELECT ${row.runId}::text, ${row.seq}::bigint, ${row.kind}::text, ${row.name}::text, ${row.resource}::text, ${row.value}::text, ${row.at}::bigint WHERE EXISTS (SELECT 1 FROM oke.oke_journal_runs WHERE id = ${row.runId} AND locked_by = ${fence.lockedBy} AND lease_token = ${fence.leaseToken}::bigint AND lease_expires_at > ${fence.now}::bigint FOR SHARE) ON CONFLICT (run_id, seq) DO NOTHING RETURNING 1 AS n`,
  );

/** The entry rewrite, taken only while the caller's fence still holds (share lock on the header). */
const updateEntryFenced = (handle: EngineTables, row: EntryRow, fence: JournalWriteFence) =>
  rawWrite(
    handle.oke_journal_entries,
    fragment`UPDATE oke.oke_journal_entries SET kind = ${row.kind}::text, name = ${row.name}::text, resource = ${row.resource}::text, value = ${row.value}::text, at = ${row.at}::bigint WHERE run_id = ${row.runId} AND seq = ${row.seq}::bigint AND EXISTS (SELECT 1 FROM oke.oke_journal_runs WHERE id = ${row.runId} AND locked_by = ${fence.lockedBy} AND lease_token = ${fence.leaseToken}::bigint AND lease_expires_at > ${fence.now}::bigint FOR SHARE) RETURNING 1 AS n`,
  );

/**
 * Journal store over the engine client, with the idempotency records, decision
 * labels and agent events that live beside it.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelJournalStore(db: EngineDb): ModelJournalStore {
  let writeBytes = 0;

  const insertEntries = async (tx: EngineTx, rows: readonly EntryRow[]): Promise<void> => {
    for (let at = 0; at < rows.length; at += ENTRY_CHUNK) {
      await tx.oke_journal_entries.insert(rows.slice(at, at + ENTRY_CHUNK), {
        onConflict: "ignore",
      });
    }
  };

  const readEntries = async (
    source: Pick<EngineDb, "oke_journal_entries">,
    runId: string,
  ): Promise<JournalEntry[]> => {
    const rows = await source.oke_journal_entries.find({
      where: { runId },
      orderBy: { seq: "asc" },
      limit: ALL_ROWS,
    });
    return rows.map(entryFromRow);
  };

  /** A run with its entries; entries kept only in the legacy header column move to rows. */
  const hydrate = async (row: RunRow): Promise<JournalRun> => {
    const entries = await readEntries(db, row.id);
    if (entries.length > 0) return runFromRow(row, entries);
    const run = runFromRow(row);
    if (run.entries.length > 0) {
      const rows = run.entries.map((entry, seq) => entryToRow(run.id, seq, entry));
      for (const entry of run.entries) writeBytes += JSON.stringify(entry).length;
      await mapped(() => db.tx((tx) => insertEntries(tx, rows)));
    }
    return run;
  };

  const stale = (runId: string): never => throwOke("JOURNAL_STALE_LEASE", { runId });

  const store: ModelJournalStore = {
    get writeBytes() {
      return writeBytes;
    },
    idempotency: createModelIdempotencyStore(db),
    decisions: createModelDecisionLabelStore(db),
    agentEvents: createModelAgentEventStore(db),
    async get(runId) {
      const row = await mapped(() => db.oke_journal_runs.one({ where: { id: runId } }));
      return row === null ? undefined : mapped(() => hydrate(row));
    },
    async put(run: JournalRun, fence?: JournalWriteFence, tx?: EngineTx) {
      writeBytes += JSON.stringify(run.entries).length;
      const row = runToRow(run);
      if (fence) {
        const updated = await mapped(() =>
          sole(db, tx).oke_journal_runs.update({
            where: fenceWhere(run.id, fence),
            set: headerSet(row, "[]", fence.leaseToken),
          }),
        );
        if (updated.count === 0) stale(run.id);
        return;
      }
      if (run.entries.length === 0) {
        await upsertHeader(sole(db, tx), row);
        return;
      }
      // A header and the entry rows that come with it stand or fall together.
      await inTx(db, tx, async (t) => {
        await upsertHeader(t, row);
        const rows = run.entries.map((entry, seq) => entryToRow(run.id, seq, entry));
        for (const entry of run.entries) writeBytes += JSON.stringify(entry).length;
        await insertEntries(t, rows);
      });
    },
    async appendEntry(
      runId: string,
      seq: number,
      entry: JournalEntry,
      fence?: JournalWriteFence,
      tx?: EngineTx,
    ) {
      writeBytes += JSON.stringify(entry).length;
      const row = entryToRow(runId, seq, entry);
      const handle = sole(db, tx);
      if (fence === undefined) {
        await mapped(() => handle.oke_journal_entries.insert(row, { onConflict: "ignore" }));
        return;
      }
      if ((await insertEntryFenced(handle, row, fence)) > 0) return;
      // Nothing inserted: the same entry already stored is a replay, anything else a lost lease.
      const stored = await mapped(() => handle.oke_journal_entries.one({ where: { runId, seq } }));
      if (stored !== null && sameEntry(entryFromRow(stored), entry)) return;
      stale(runId);
    },
    async updateEntry(
      runId: string,
      seq: number,
      entry: JournalEntry,
      fence: JournalWriteFence,
      tx?: EngineTx,
    ) {
      writeBytes += JSON.stringify(entry).length;
      const row = entryToRow(runId, seq, entry);
      if ((await updateEntryFenced(sole(db, tx), row, fence)) === 0) stale(runId);
    },
    async list() {
      const rows = await mapped(() => db.oke_journal_runs.find({ limit: ALL_ROWS }));
      const runs: JournalRun[] = [];
      for (const row of rows) runs.push(await mapped(() => hydrate(row)));
      return runs;
    },
    async acquireLease(runId, instanceId, now, leaseMs) {
      // One statement: the row is taken only if no other claimer holds its lock
      // (`SKIP LOCKED`) and it is free, ours, or lapsed.
      const won = await rawWrite(
        db.oke_journal_runs,
        fragment`UPDATE oke.oke_journal_runs SET locked_by = ${instanceId}, lease_expires_at = ${now + leaseMs}::bigint, lease_token = COALESCE(lease_token, 0) + 1 WHERE id = (SELECT id FROM oke.oke_journal_runs WHERE id = ${runId} AND (locked_by IS NULL OR locked_by = ${instanceId} OR (lease_expires_at IS NOT NULL AND lease_expires_at <= ${now}::bigint)) FOR UPDATE SKIP LOCKED) RETURNING 1 AS n`,
      );
      return won > 0;
    },
    async cas(runId, instanceId, now, leaseMs, update) {
      return mapped(() =>
        db.tx(async (tx) => {
          const [claimed] = await tx.oke_journal_runs.find({
            where: claimWhere(runId, instanceId, now),
            limit: 1,
            lock: Lock.update,
            wait: Wait.skip,
          });
          if (!claimed) {
            const held = await tx.oke_journal_runs.one({
              where: { id: runId },
            });
            if (held === null) return "missing" as const;
            const leaseExpiresAt = runFromRow(held).leaseExpiresAt;
            return {
              lease: true as const,
              ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
            };
          }
          const current = runFromRow(claimed);
          const stored = await readEntries(tx, runId);
          if (stored.length > 0) (current as { entries: JournalEntry[] }).entries = stored;
          const next = update(current) ?? current;
          const heldToken = current.leaseToken ?? 0;
          const renew =
            current.lockedBy === instanceId &&
            current.leaseExpiresAt !== undefined &&
            current.leaseExpiresAt > now &&
            current.leaseToken !== undefined;
          next.lockedBy = instanceId;
          next.leaseExpiresAt = now + leaseMs;
          next.leaseToken = renew ? heldToken : heldToken + 1;
          const header = runToRow({ ...next, entries: [] });
          const heldTokens: Array<{ id: string; leaseToken: number | null }> =
            heldToken === 0
              ? [
                  { id: runId, leaseToken: 0 },
                  { id: runId, leaseToken: null },
                ]
              : [{ id: runId, leaseToken: heldToken }];
          const written = await tx.oke_journal_runs.update({
            // A run that never had a token reads as 0, whether the column is 0 or NULL.
            where: or(heldTokens),
            set: headerSet(header, "[]", Math.max(heldToken, next.leaseToken)),
          });
          if (written.count === 0) stale(runId);
          // The header now carries this holder's fence, under this transaction's row lock.
          const fenced = next.leaseExpiresAt > now;
          for (let seq = 0; seq < next.entries.length; seq++) {
            const entry = next.entries[seq];
            if (!entry) continue;
            const prev = current.entries[seq];
            if (prev === undefined) {
              if (!fenced) stale(runId);
              const inserted = await tx.oke_journal_entries.insert(entryToRow(runId, seq, entry), {
                onConflict: "ignore",
              });
              if (inserted === null) stale(runId);
            } else if (!sameEntry(prev, entry)) {
              if (!fenced) stale(runId);
              const updated = await tx.oke_journal_entries.update({
                where: { runId, seq },
                set: entryValues(entryToRow(runId, seq, entry)),
              });
              if (updated.count === 0) stale(runId);
            }
          }
          return "ok" as const;
        }),
      ).catch(async (error: unknown) => {
        if (!isOutcomeUnknown(error)) throw error;
        // A lost `COMMIT` may have landed. The caller sees a failure and gives up the step it
        // took the run for (a decision review would keep its answer and lose its labels), so look
        // first: the header carries this call's holder and lease expiry only if the commit did.
        const header = await mapped(() => db.oke_journal_runs.one({ where: { id: runId } })).catch(
          () => null,
        );
        if (header?.lockedBy === instanceId && header.leaseExpiresAt === now + leaseMs)
          return "ok" as const;
        throw error;
      });
    },
    async renewLeaseExpiry(runId, expiresAt, fence) {
      const renewed = await rawWrite(
        db.oke_journal_runs,
        fragment`UPDATE oke.oke_journal_runs SET lease_expires_at = GREATEST(COALESCE(lease_expires_at, 0), ${expiresAt}::bigint) WHERE id = ${runId} AND locked_by = ${fence.lockedBy} AND lease_token = ${fence.leaseToken}::bigint AND lease_expires_at > ${fence.now}::bigint RETURNING 1 AS n`,
      );
      return renewed > 0;
    },
    async releaseLease(runId, instanceId) {
      await mapped(() =>
        db.oke_journal_runs.update({
          where: { id: runId, lockedBy: instanceId },
          set: { lockedBy: null, leaseExpiresAt: null },
        }),
      );
    },
    async claimDueSleep(instanceId, now, leaseMs) {
      const due = or([
        { status: "sleeping", wakeAt: lte(now), lockedBy: null },
        { status: "sleeping", wakeAt: lte(now), leaseExpiresAt: lte(now) },
      ]);
      // The scheduler asks every tick and almost always finds nothing: an unlocked
      // probe answers that without a transaction. A hit is claimed under the row lock below.
      const probe = await mapped(() => db.oke_journal_runs.find({ where: due, limit: 1 }));
      if (probe.length === 0) return undefined;
      return mapped(() =>
        db.tx(async (tx) => {
          const [row] = await tx.oke_journal_runs.find({
            where: due,
            orderBy: { wakeAt: "asc" },
            limit: 1,
            lock: Lock.update,
            wait: Wait.skip,
          });
          if (!row) return undefined;
          const leaseToken = (row.leaseToken ?? 0) + 1;
          await tx.oke_journal_runs.update({
            where: { id: row.id },
            set: {
              lockedBy: instanceId,
              leaseExpiresAt: now + leaseMs,
              leaseToken,
            },
          });
          const run = runFromRow(row);
          run.lockedBy = instanceId;
          run.leaseExpiresAt = now + leaseMs;
          run.leaseToken = leaseToken;
          return run;
        }),
      );
    },
    async listOrphans(now) {
      const open = inList(["running", "sleeping", "compensating"]);
      const rows = await mapped(() =>
        db.oke_journal_runs.find({
          where: or([
            { status: open, lockedBy: null },
            { status: open, leaseExpiresAt: lte(now) },
          ]),
          limit: ALL_ROWS,
        }),
      );
      return rows.map((row) => runFromRow(row));
    },
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
  };
  return store;
}

export { JOURNAL_DEFAULT_LEASE_MS };
