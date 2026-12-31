/**
 * The signal queue on the OKModel client — `oke_signal_messages`,
 * `oke_signal_writes`. The bus (subscriptions, `once` / `broadcast` / `live`
 * delivery, retries, dead letters, replay) is `drivers/signal-table-bus.ts`;
 * this file is its table. It is the only `postgres` signal driver.
 *
 * - `once` rows are claimed with `find({ lock: Lock.update, wait: Wait.skip })`: a
 *   second consumer skips the row the first is claiming, so one row reaches one
 *   consumer. A lease that lapsed is reclaimed by the next claim.
 * - A row's `db_at` is the database clock, never this process's. OKModel's typed
 *   writes take no database-side expression, so a commit's insert is a `raw`
 *   statement, and the fan-out cursor is read from the database clock the same
 *   way. An emit into the caller's `tx` may arrive on an `unscoped()` client,
 *   which refuses raw writes (OKM1701): it reads the clock once and inserts
 *   typed rows.
 * - Other instances wake on `tx.notify(channel)` / `listen(db, channel, options, fn)`
 *   (`okmodel/pg/listen`, imported on the first bus open). The listener polls when
 *   the connection cannot be pushed to (PGlite), at the interval the bus was opened with.
 * - A commit whose reply is lost is sent once more with the same message ids; the
 *   insert skips an id that is there, so a resend never duplicates a message. An
 *   emit with an `idempotencyKey` derives its id from it, so the caller's own
 *   retry is skipped the same way.
 * - An emit takes an optional OKModel `tx`, so the row commits with the
 *   application's own writes, and the wake-up goes out when that transaction
 *   commits.
 */
import { fragment, lt, raw, trusted } from "okmodel/pg";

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
import {
  ALL_ROWS,
  isOutcomeUnknown,
  isUniqueViolation,
  mapped,
  type EngineDb,
  type EngineTables,
  type EngineTx,
} from "./db.ts";

/** The database clock, epoch ms. */
class DatabaseClock {
  db_now = 0;
}

/** Result row of the raw message insert (`RETURNING id`). */
class InsertedMessage {
  id = "";
  /** `pg_notify(...)` as text, so the wake-up rides in the insert's own statement. */
  woke = "";
}

/**
 * A message row as a raw statement returns it: the columns of
 * `oke_signal_messages`, aliased in the statement to the table's field names so
 * each decodes as its field does.
 */
class MessageRow {
  id = "";
  signal: string | null = "";
  payload: string | null = "";
  orderingKey: string | null = null;
  delivery: string | null = "";
  attempts: number | null = 0;
  failures: string | null = "";
  createdAt: number | null = 0;
  availableAt: number | null = 0;
  status: string | null = "";
  lockedBy: string | null = null;
  leaseExpiresAt: number | null = null;
  deliveredTo: string | null = "";
  parentRunId: string | null = null;
  origin: string | null = null;
  dbAt: number | null = null;
}

/** A fan-out poll row: a message (none, when the table has no match) and the database clock. */
class FanoutRow extends MessageRow {
  db_now = 0;
}

/** The database clock now, as `db_at` stores it. A raw read, so an `unscoped()` client allows it. */
async function databaseClock(tx: EngineTables): Promise<number> {
  const [row] = await raw(
    trusted(tx.oke_signal_messages, "engine state: signal db_at from the database clock"),
    DatabaseClock,
    "read",
    fragment`SELECT (extract(epoch from clock_timestamp())*1000)::bigint AS db_now`,
  );
  if (row === undefined) throw new Error("postgres signal: the database returned no clock");
  return Number(row.db_now);
}

/** A stored `oke_signal_messages` row. */
type StoredMessage = NonNullable<Awaited<ReturnType<EngineDb["oke_signal_messages"]["one"]>>>;

function signalRowFromStored(row: StoredMessage | MessageRow): SignalRow {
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
    origin: row.origin,
    dbAt: row.dbAt,
  };
}

/** The signal tables on the engine client, as a {@link SignalTable}. */
export function createModelSignalTable(
  db: EngineDb,
  options: { readonly pollMs?: number } = {},
): SignalTable<EngineTx> {
  const messages = db.oke_signal_messages;
  const insertHandle = (tx: EngineTables) =>
    trusted(tx.oke_signal_messages, "engine state: signal db_at from the database clock");
  const readHandle = trusted(
    messages,
    "engine state: one-statement fan-out poll and once claim on the signal table",
  );

  /**
   * Insert one message, stamping `db_at` with the database clock, and wake the
   * other instances. One statement: `RETURNING` calls `pg_notify`, and the
   * `NOTIFY` is delivered when the statement commits, on its own or with the
   * transaction it runs in.
   *
   * @returns `false` when a row with this id is already there: nothing changed
   */
  const insertMessage = async (tx: EngineTables, m: NewSignalMessage): Promise<boolean> => {
    const inserted = await raw(
      insertHandle(tx),
      InsertedMessage,
      "write",
      fragment`INSERT INTO oke.oke_signal_messages (id, signal, payload, ordering_key, delivery, attempts, failures, created_at, available_at, status, locked_by, lease_expires_at, delivered_to, parent_run_id, origin, db_at) VALUES (${m.id}, ${m.signal}, ${m.payload}, ${m.orderingKey}, ${m.delivery}, 0, '[]', ${m.createdAt}, ${m.availableAt}, 'pending', NULL, NULL, '[]', ${m.parentRunId}, ${m.origin}, (extract(epoch from clock_timestamp())*1000)::bigint) ON CONFLICT (id) DO NOTHING RETURNING id, pg_notify(${SIGNAL_CHANNEL}, '')::text AS woke`,
    );
    return inserted.length > 0;
  };

  /**
   * Send one commit. Safe to send again with the same message ids: a message
   * that is there is skipped. A message can also be there from an earlier emit
   * with the same `idempotencyKey`, so when every message is skipped the first
   * write marker tells whether this commit landed (it is atomic).
   *
   * @param resending - An earlier send of this commit lost its reply
   */
  const sendCommit = async (
    writes: ReadonlyMap<string, string>,
    newMessages: readonly NewSignalMessage[],
    resending: boolean,
  ): Promise<void> => {
    // One message and nothing staged beside it is one statement, no transaction.
    const [only] = newMessages;
    if (writes.size === 0 && newMessages.length === 1 && only !== undefined) {
      await mapped(() => insertMessage(db, only));
      return;
    }
    await mapped(() =>
      db.tx(async (tx) => {
        let fresh = newMessages.length === 0;
        for (const m of newMessages) {
          if (await insertMessage(tx, m)) fresh = true;
        }
        // Every message skipped, or none to tell by on a resend: ask for the first marker.
        const [key] = writes.keys();
        const ask = newMessages.length === 0 ? resending : !fresh;
        if (ask && key !== undefined) {
          if ((await tx.oke_signal_writes.one({ where: { key } })) !== null) return;
        }
        for (const [marker, value] of writes) {
          await tx.oke_signal_writes.insert({ key: marker, value });
        }
        if (newMessages.length === 0) await tx.notify(SIGNAL_CHANNEL);
      }),
    );
  };

  return {
    async readFanout(lower, seen = []) {
      // One statement, rows and clock together, as the 0.24 path read them. The
      // `LEFT JOIN` returns the clock even when no row matches. Rows already
      // delivered here stay in the overlap window; `seen` keeps them off the wire.
      const found = await mapped(() =>
        raw(
          readHandle,
          FanoutRow,
          "read",
          fragment`SELECT m.id AS id, m.signal AS signal, m.payload AS payload, m.ordering_key AS "orderingKey", m.delivery AS delivery, m.attempts AS attempts, m.failures AS failures, m.created_at AS "createdAt", m.available_at AS "availableAt", m.status AS status, m.locked_by AS "lockedBy", m.lease_expires_at AS "leaseExpiresAt", m.delivered_to AS "deliveredTo", m.parent_run_id AS "parentRunId", m.origin AS origin, m.db_at AS "dbAt", clock.db_now AS db_now FROM (SELECT (extract(epoch from clock_timestamp())*1000)::bigint AS db_now) AS clock LEFT JOIN oke.oke_signal_messages m ON m.delivery IN ('broadcast', 'live') AND m.db_at >= ${lower}::bigint AND m.id NOT IN (SELECT json_array_elements_text(${JSON.stringify(seen)}::text::json)) ORDER BY m.db_at ASC`,
        ),
      );
      const first = found[0];
      if (first === undefined) {
        throw new Error("postgres signal: fanout poll did not return db_now");
      }
      return {
        // The LEFT JOIN yields one row with a null `id` when nothing matched.
        rows: found.filter((row) => (row.id as string | null) !== null).map(signalRowFromStored),
        dbNow: Number(first.db_now),
      };
    },
    async claimOnce(signal, now, subscriberId, leaseMs) {
      // One statement. A key with a row in flight under a live lease holds back
      // the rest of its keyed rows (unkeyed rows are never held back), and a row
      // another consumer is claiming is skipped, so one row reaches one consumer.
      //
      // The `NOT EXISTS` is a hint, not the guard: under READ COMMITTED it cannot see another
      // consumer's uncommitted claim. `oke_signal_messages_key_inflight` (one `inflight` row per
      // signal and key) is the guard. The consumer that loses that race gets a unique violation:
      // there is nothing to claim for it right now, and the next wake or poll tries again.
      const claimed = await mapped(() =>
        raw(
          readHandle,
          MessageRow,
          "write",
          fragment`UPDATE oke.oke_signal_messages SET status = 'inflight', locked_by = ${subscriberId}, attempts = COALESCE(attempts, 0) + 1, lease_expires_at = ${now + leaseMs}::bigint WHERE id = (SELECT m.id FROM oke.oke_signal_messages m WHERE m.signal = ${signal} AND m.delivery = 'once' AND m.available_at <= ${now}::bigint AND ((m.status = 'pending' AND m.locked_by IS NULL) OR (m.status = 'inflight' AND m.lease_expires_at IS NOT NULL AND m.lease_expires_at <= ${now}::bigint)) AND (m.ordering_key IS NULL OR NOT EXISTS (SELECT 1 FROM oke.oke_signal_messages h WHERE h.signal = m.signal AND h.ordering_key = m.ordering_key AND h.id <> m.id AND h.status = 'inflight' AND h.lease_expires_at IS NOT NULL AND h.lease_expires_at > ${now}::bigint)) ORDER BY m.created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id, signal, payload, ordering_key AS "orderingKey", delivery, attempts, failures, created_at AS "createdAt", available_at AS "availableAt", status, locked_by AS "lockedBy", lease_expires_at AS "leaseExpiresAt", delivered_to AS "deliveredTo", parent_run_id AS "parentRunId", origin, db_at AS "dbAt"`,
        ).catch((error: unknown) => {
          if (isUniqueViolation(error)) return [];
          throw error;
        }),
      );
      const [hit] = claimed;
      return hit === undefined ? undefined : signalRowFromStored(hit);
    },
    async commit(writes, newMessages) {
      try {
        await sendCommit(writes, newMessages, false);
      } catch (error) {
        if (!isOutcomeUnknown(error)) throw error;
        // A lost `COMMIT` (OKM1401), or the lost reply of the one statement (OKM1402), may have
        // landed. A caller that sees a failure emits again, with new message ids, and a `once`
        // message would be delivered twice; so send these ids once more.
        try {
          await sendCommit(writes, newMessages, true);
        } catch {
          // The first send may have landed, whatever stopped the second: the outcome stays unknown.
          throw error;
        }
      }
    },
    async enqueue(tx, newMessages) {
      await mapped(async () => {
        if (newMessages.length > 0) {
          const dbAt = await databaseClock(tx);
          // A duplicate id is skipped, so a resend of the caller's commit queues nothing twice.
          await tx.oke_signal_messages.insert(
            newMessages.map((m) => ({
              ...m,
              attempts: 0,
              failures: "[]",
              status: "pending",
              lockedBy: null,
              leaseExpiresAt: null,
              deliveredTo: "[]",
              dbAt,
            })),
            { onConflict: "ignore", returning: false },
          );
        }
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
          },
        }),
      );
    },
    async renewLease(id, attempts, leaseExpiresAt) {
      await mapped(() =>
        messages.update({
          where: { id, status: "inflight", attempts },
          set: { leaseExpiresAt },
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
      const { listen } = await import("okmodel/pg/listen");
      const watch = listen(
        db,
        SIGNAL_CHANNEL,
        {
          ...(every !== undefined ? { maxLag: Math.max(1_000, every) } : {}),
          onError: () => {
            /* The next wake or poll retries. */
          },
        },
        () => onWake(),
      );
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
  options: Omit<SignalOpenOptions, "durablePath"> & { readonly lagMs?: number },
): Promise<SignalBus & Pick<TableSignalBus<EngineTx>, "emitInTransaction">> {
  return createTableSignalBus(createModelSignalTable(db, { pollMs: options.pollMs }), {
    signals: options.signals,
    now: options.now,
    leaseMs: options.leaseMs,
    lagMs: options.lagMs,
    pollMs: options.pollMs,
    concurrency: options.concurrency,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  });
}
