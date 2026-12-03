/**
 * The signal queue on the OKModel client — `oke_signal_messages`,
 * `oke_signal_writes`. The bus (subscriptions, `once` / `broadcast` / `live`
 * delivery, retries, dead letters, replay) is `drivers/signal-table-bus.ts`,
 * shared with the SQL driver; this file is its table.
 *
 * - `once` rows are claimed with `find({ lock: "update", wait: "skip" })`: a
 *   second consumer skips the row the first is claiming, so one row reaches one
 *   consumer. A lease that lapsed is reclaimed by the next claim.
 * - A row's `db_at` is the database clock at insert. OKModel's typed writes take
 *   no database-side expression, so the insert is the one `raw` statement here,
 *   and the fan-out cursor is read from the database clock the same way.
 * - Other instances wake on `tx.notify(channel)` / `db.watch(channel, fn)`. The
 *   watch polls when the connection cannot be pushed to (PGlite), at the
 *   interval the bus was opened with.
 * - An emit takes an optional OKModel `tx`, so the row commits with the
 *   application's own writes, and the wake-up goes out when that transaction
 *   commits.
 */
import { fragment, gt, gte, inList, lt, lte, notIn, or, raw, trusted } from "okmodel/pg";

import type { SignalDelivery } from "../manifest/types.ts";
import {
  createTableSignalBus,
  SIGNAL_CHANNEL,
  type NewSignalMessage,
  type SignalRow,
  type SignalTable,
  type TableSignalBus,
} from "../drivers/signal-table-bus.ts";
import type { SignalBus, SignalOpenOptions } from "../drivers/signal-types.ts";
import { ALL_ROWS, mapped, type EngineDb, type EngineTx } from "./db.ts";

/** Result row of the raw message insert (`RETURNING id`). */
class InsertedMessage {
  id = "";
}

/** Result row of the database-clock read. */
class DatabaseClock {
  db_now = 0;
}

/** A stored `oke_signal_messages` row. */
type StoredMessage = NonNullable<Awaited<ReturnType<EngineDb["oke_signal_messages"]["one"]>>>;

function signalRowFromStored(row: StoredMessage): SignalRow {
  return {
    id: row.id,
    signal: row.signal ?? "",
    payload: row.payload ?? "null",
    orderingKey: row.orderingKey,
    delivery: (row.delivery ?? "once") as SignalDelivery,
    attempts: row.attempts ?? 0,
    failures: row.failures ?? "[]",
    createdAt: row.createdAt ?? 0,
    availableAt: row.availableAt ?? 0,
    status: (row.status ?? "pending") as SignalRow["status"],
    lockedBy: row.lockedBy,
    leaseExpiresAt: row.leaseExpiresAt,
    deliveredTo: row.deliveredTo ?? "[]",
    parentRunId: row.parentRunId,
    dbAt: row.dbAt,
  };
}

/** The signal tables on the engine client, as a {@link SignalTable}. */
export function createModelSignalTable(
  db: EngineDb,
  options: { readonly pollMs?: number } = {},
): SignalTable<EngineTx> {
  const messages = db.oke_signal_messages;
  const insertHandle = (tx: EngineTx) =>
    trusted(tx.oke_signal_messages, "engine state: signal db_at from the database clock");
  const clock = trusted(messages, "engine state: database clock for the signal fan-out cursor");

  /** Insert one message, stamping `db_at` with the database clock. */
  const insertMessage = async (tx: EngineTx, m: NewSignalMessage): Promise<void> => {
    await raw(
      insertHandle(tx),
      InsertedMessage,
      "write",
      fragment`INSERT INTO oke_signal_messages (id, signal, payload, ordering_key, delivery, attempts, failures, created_at, available_at, status, locked_by, lease_expires_at, delivered_to, parent_run_id, db_at) VALUES (${m.id}, ${m.signal}, ${m.payload}, ${m.orderingKey}, ${m.delivery}, 0, '[]', ${m.createdAt}, ${m.availableAt}, 'pending', NULL, NULL, '[]', ${m.parentRunId}, (extract(epoch from clock_timestamp())*1000)::bigint) RETURNING id`,
    );
  };

  return {
    async readFanout(lower) {
      // The clock is read first, so a row that commits between the two reads
      // has `db_at` at or after it and shows up on the next pass too.
      const [now] = await mapped(() =>
        raw(
          clock,
          DatabaseClock,
          "read",
          fragment`SELECT (extract(epoch from clock_timestamp())*1000)::bigint AS db_now`,
        ),
      );
      if (now === undefined) {
        throw new Error("postgres signal: fanout poll did not return db_now");
      }
      const found = await mapped(() =>
        messages.find({
          where: { delivery: inList(["broadcast", "live"]), dbAt: gte(lower) },
          orderBy: { dbAt: "asc" },
          limit: ALL_ROWS,
        }),
      );
      return { rows: found.map(signalRowFromStored), dbNow: Number(now.db_now) };
    },
    claimOnce(signal, now, subscriberId, leaseMs) {
      return mapped(() =>
        db.tx(async (tx) => {
          // A key with a row in flight under a live lease holds back the rest
          // of its keyed rows. Unkeyed rows are never held back.
          const inflight = await tx.oke_signal_messages.find({
            where: {
              signal,
              delivery: "once",
              status: "inflight",
              leaseExpiresAt: gt(now),
            },
            limit: ALL_ROWS,
          });
          const blocked = [
            ...new Set(
              inflight.flatMap((row) => (row.orderingKey === null ? [] : [row.orderingKey])),
            ),
          ];
          const due = { signal, delivery: "once", availableAt: lte(now) } as const;
          const claimable = [
            { ...due, status: "pending", lockedBy: null },
            { ...due, status: "inflight", leaseExpiresAt: lte(now) },
          ] as const;
          const [hit] = await tx.oke_signal_messages.find({
            where: or(
              blocked.length === 0
                ? [...claimable]
                : claimable.flatMap((c) => [
                    { ...c, orderingKey: null },
                    { ...c, orderingKey: notIn(blocked) },
                  ]),
            ),
            orderBy: { createdAt: "asc" },
            limit: 1,
            lock: "update",
            wait: "skip",
          });
          if (!hit) return undefined;
          const attempts = (hit.attempts ?? 0) + 1;
          const leaseExpiresAt = now + leaseMs;
          await tx.oke_signal_messages.update({
            where: { id: hit.id },
            set: { status: "inflight", lockedBy: subscriberId, attempts, leaseExpiresAt },
          });
          return signalRowFromStored({
            ...hit,
            status: "inflight",
            lockedBy: subscriberId,
            attempts,
            leaseExpiresAt,
          });
        }),
      );
    },
    async commit(writes, newMessages) {
      await mapped(() =>
        db.tx(async (tx) => {
          for (const [key, value] of writes) {
            await tx.oke_signal_writes.insert({ key, value });
          }
          for (const m of newMessages) await insertMessage(tx, m);
          await tx.notify(SIGNAL_CHANNEL);
        }),
      );
    },
    async enqueue(tx, newMessages) {
      await mapped(async () => {
        for (const m of newMessages) await insertMessage(tx, m);
        await tx.notify(SIGNAL_CHANNEL);
      });
    },
    async settle(id, settlement) {
      await mapped(() =>
        messages.update({
          where: { id },
          set: {
            status: settlement.status,
            lockedBy: null,
            leaseExpiresAt: null,
            ...(settlement.failures !== undefined ? { failures: settlement.failures } : {}),
            ...(settlement.availableAt !== undefined
              ? { availableAt: settlement.availableAt }
              : {}),
          },
        }),
      );
    },
    async setFailures(id, failures) {
      await mapped(() => messages.update({ where: { id }, set: { failures } }));
    },
    async liveHistory(signal) {
      const found = await mapped(() =>
        messages.find({
          where: { signal, delivery: "live" },
          orderBy: { createdAt: "asc" },
          limit: ALL_ROWS,
        }),
      );
      return found.map(signalRowFromStored);
    },
    async deleteLive(id) {
      await mapped(() => messages.delete({ where: { id, delivery: "live" } }));
    },
    async rowsOf(signal) {
      const found = await mapped(() => messages.find({ where: { signal }, limit: ALL_ROWS }));
      return found.map(signalRowFromStored);
    },
    async deadRows(signal) {
      const found = await mapped(() =>
        messages.find({ where: { signal, status: "dead" }, limit: ALL_ROWS }),
      );
      return found.map(signalRowFromStored);
    },
    async byId(id) {
      const row = await mapped(() => messages.one({ where: { id } }));
      return row === null ? undefined : signalRowFromStored(row);
    },
    async setPayload(id, payload) {
      await mapped(() => messages.update({ where: { id }, set: { payload } }));
    },
    async requeue(id, availableAt, deliveredTo) {
      await mapped(() =>
        messages.update({
          where: { id },
          set: {
            status: "pending",
            lockedBy: null,
            leaseExpiresAt: null,
            attempts: 0,
            availableAt,
            deliveredTo,
          },
        }),
      );
    },
    async discardDead(id, signal) {
      const removed = await mapped(() =>
        messages.delete({ where: { id, signal, status: "dead" } }),
      );
      return removed.count;
    },
    async readWrite(key) {
      const row = await mapped(() => db.oke_signal_writes.one({ where: { key } }));
      return row?.value ?? undefined;
    },
    async deleteBroadcastBefore(cutoff) {
      await mapped(() => messages.delete({ where: { delivery: "broadcast", dbAt: lt(cutoff) } }));
    },
    async listen(onWake) {
      const every = options.pollMs !== undefined && options.pollMs > 0 ? options.pollMs : undefined;
      const watch = db.watch(SIGNAL_CHANNEL, () => onWake(), {
        ...(every !== undefined ? { every: Math.max(1_000, every) } : {}),
        onError: () => {
          /* The next wake or poll retries. */
        },
      });
      // The first run and the delivery self-test finish before the bus opens, so
      // a commit after that point always wakes this instance, and one before it
      // is read by that first run.
      await watch.run().catch(() => {});
      return () => watch.stop();
    },
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
  };
}

/**
 * Open a signal bus over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 * @param options - Declarations, clock, lease, lag window, poll interval
 */
export function openModelSignal(
  db: EngineDb,
  options: Omit<SignalOpenOptions, "sql" | "durablePath"> & { readonly lagMs?: number },
): Promise<SignalBus & Pick<TableSignalBus<EngineTx>, "emitInTransaction">> {
  return createTableSignalBus(createModelSignalTable(db, { pollMs: options.pollMs }), {
    signals: options.signals,
    now: options.now,
    leaseMs: options.leaseMs,
    lagMs: options.lagMs,
    pollMs: options.pollMs,
  });
}
