/**
 * Durable-run journal on the OKModel client — `oke_journal_runs`,
 * `oke_journal_entries`. Same rows and same lease, fencing and reclaim rules as
 * the `postgres` driver in `drivers/journal-postgres.ts`.
 *
 * Run leases are claimed with `find({ lock: "update", wait: "skip" })`, so a
 * second worker skips a run another one is claiming. Every header or entry
 * write of a leased run carries the lease token in its `where` (or in a
 * `lock: "share"` read of the header, for entries); a holder whose lease was
 * reclaimed finds no row and gets `JOURNAL_STALE_LEASE`.
 *
 * `put`, `appendEntry` and `updateEntry` take an optional OKModel `tx`, so the
 * application can write a journal entry and its own rows in one transaction.
 */
import { gt, inList, lte, or } from "okmodel/pg";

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
import { ALL_ROWS, inTx, mapped, type EngineDb, type EngineTx } from "./db.ts";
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

  /** Throws when the fence no longer holds. Takes a share lock on the header until the transaction ends. */
  const holdFence = async (tx: EngineTx, runId: string, fence: JournalWriteFence) => {
    const rows = await tx.oke_journal_runs.find({
      where: fenceWhere(runId, fence),
      limit: 1,
      lock: "share",
    });
    return rows.length > 0;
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
        const updated = await inTx(db, tx, (t) =>
          t.oke_journal_runs.update({
            where: fenceWhere(run.id, fence),
            set: headerSet(row, "[]", fence.leaseToken),
          }),
        );
        if (updated.count === 0) stale(run.id);
        return;
      }
      await inTx(db, tx, async (t) => {
        const inserted = await t.oke_journal_runs.insert(row, {
          onConflict: "ignore",
        });
        if (inserted === null) {
          const [existing] = await t.oke_journal_runs.find({
            where: { id: run.id },
            limit: 1,
            lock: "update",
          });
          await t.oke_journal_runs.update({
            where: { id: run.id },
            set: headerSet(
              row,
              row.entries,
              Math.max(existing?.leaseToken ?? 0, row.leaseToken ?? 0),
            ),
          });
        }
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
      await inTx(db, tx, async (t) => {
        if (fence === undefined) {
          await t.oke_journal_entries.insert(row, { onConflict: "ignore" });
          return;
        }
        if (await holdFence(t, runId, fence)) {
          const inserted = await t.oke_journal_entries.insert(row, {
            onConflict: "ignore",
          });
          if (inserted !== null) return;
        }
        const stored = await t.oke_journal_entries.one({
          where: { runId, seq },
        });
        if (stored !== null && sameEntry(entryFromRow(stored), entry)) return;
        stale(runId);
      });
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
      await inTx(db, tx, async (t) => {
        if (!(await holdFence(t, runId, fence))) stale(runId);
        const updated = await t.oke_journal_entries.update({
          where: { runId, seq },
          set: entryValues(row),
        });
        if (updated.count === 0) stale(runId);
      });
    },
    async list() {
      const rows = await mapped(() => db.oke_journal_runs.find({ limit: ALL_ROWS }));
      const runs: JournalRun[] = [];
      for (const row of rows) runs.push(await mapped(() => hydrate(row)));
      return runs;
    },
    async acquireLease(runId, instanceId, now, leaseMs) {
      return mapped(() =>
        db.tx(async (tx) => {
          const [claimed] = await tx.oke_journal_runs.find({
            where: claimWhere(runId, instanceId, now),
            limit: 1,
            lock: "update",
            wait: "skip",
          });
          if (!claimed) return false;
          await tx.oke_journal_runs.update({
            where: { id: runId },
            set: {
              lockedBy: instanceId,
              leaseExpiresAt: now + leaseMs,
              leaseToken: (claimed.leaseToken ?? 0) + 1,
            },
          });
          return true;
        }),
      );
    },
    async cas(runId, instanceId, now, leaseMs, update) {
      return mapped(() =>
        db.tx(async (tx) => {
          const [claimed] = await tx.oke_journal_runs.find({
            where: claimWhere(runId, instanceId, now),
            limit: 1,
            lock: "update",
            wait: "skip",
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
      );
    },
    async renewLeaseExpiry(runId, expiresAt, fence) {
      return mapped(() =>
        db.tx(async (tx) => {
          const [held] = await tx.oke_journal_runs.find({
            where: fenceWhere(runId, fence),
            limit: 1,
            lock: "update",
          });
          if (!held) return false;
          await tx.oke_journal_runs.update({
            where: { id: runId },
            set: {
              leaseExpiresAt: Math.max(held.leaseExpiresAt ?? 0, expiresAt),
            },
          });
          return true;
        }),
      );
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
      return mapped(() =>
        db.tx(async (tx) => {
          const [row] = await tx.oke_journal_runs.find({
            where: or([
              { status: "sleeping", wakeAt: lte(now), lockedBy: null },
              {
                status: "sleeping",
                wakeAt: lte(now),
                leaseExpiresAt: lte(now),
              },
            ]),
            orderBy: { wakeAt: "asc" },
            limit: 1,
            lock: "update",
            wait: "skip",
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
