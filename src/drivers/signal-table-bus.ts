/**
 * The signal bus over a table — everything the `postgres` signal driver does
 * that is not a statement: subscriptions, `once` / `broadcast` / `live`
 * delivery, retries and the dead-letter queue, replay, live resume, stats.
 *
 * The bus talks to its storage through {@link SignalTable}, which the OKModel
 * store (`engine-state/signals.ts`) implements over `oke_signal_messages` /
 * `oke_signal_writes`. The split keeps delivery semantics apart from statements.
 */

import type { SignalDecl } from "../elements/signal/declare.ts";
import { DryRunWriteIsolationError, setDryRunMessageId, withDryRun } from "../kernel/dry-run.ts";
import { OkeError, OKE_ERRORS } from "../kernel/errors.ts";
import { LIVE_RESUME_GAP } from "../kernel/errors-live-resume.ts";
import { isOutcomeUnknown } from "../kernel/outcome-unknown.ts";
import type { SignalDelivery } from "../manifest/types.ts";
import { newId } from "../kernel/new-id.ts";
import { createLiveIterable } from "./signal-live-iter.ts";
import { createOncePool, describeSignalJob, resolveSignalConcurrency } from "./signal-pool.ts";
import { liveIdsToPrune, skipAfterId } from "./signal-retention.ts";
import {
  SIGNAL_DEFAULT_LEASE_MS,
  signalIdempotentId,
  validateSignalEmitPayload,
  type DeadLetter,
  type LiveEvent,
  type LiveHandler,
  type LiveSubscribeOptions,
  type SignalBus,
  type SignalDiscardOptions,
  type SignalEmitOptions,
  type SignalFailureReason,
  type SignalHandler,
  type SignalMessage,
  type SignalReplayOptions,
  type SignalReplayResult,
  type SignalStats,
  type SignalTransaction,
  type SignalUnsubscribe,
} from "./signal-types.ts";

/** Wake-up channel of the signal queue (`NOTIFY` / `LISTEN`). */
export const SIGNAL_CHANNEL = "oke_signal";

/**
 * Default overlap window for postgres broadcast and live polls (ms).
 * A commit that lands more than this long after its `db_at` can be missed.
 */
export const POSTGRES_SIGNAL_DEFAULT_LAG_MS = 30_000;

/** One `oke_signal_messages` row, with the field names of the declared table. */
export interface SignalRow {
  readonly id: string;
  readonly signal: string;
  /** JSON text. */
  readonly payload: string;
  readonly orderingKey: string | null;
  readonly delivery: SignalDelivery;
  readonly attempts: number;
  /** JSON text of the failure reasons. */
  readonly failures: string;
  readonly createdAt: number;
  readonly availableAt: number;
  readonly status: "pending" | "inflight" | "delivered" | "dead";
  readonly lockedBy: string | null;
  readonly leaseExpiresAt: number | null;
  /** JSON text of the subscriber ids a broadcast already reached. */
  readonly deliveredTo: string;
  readonly parentRunId: string | null;
  /** JSON text of the {@link SignalOrigin}. */
  readonly origin: string | null;
  /** Database clock at insert, not the application clock. */
  readonly dbAt: number | null;
}

/** A message the bus emits. The table adds the database-clock `dbAt`. */
export interface NewSignalMessage {
  readonly id: string;
  readonly signal: string;
  /** JSON text. */
  readonly payload: string;
  readonly orderingKey: string | null;
  readonly delivery: SignalDelivery;
  readonly createdAt: number;
  readonly availableAt: number;
  readonly parentRunId: string | null;
  /** JSON text of the {@link SignalOrigin}. */
  readonly origin: string | null;
}

/** How a delivery attempt leaves a `once` message. */
export interface SignalSettlement {
  readonly status: SignalRow["status"];
  /** JSON text. Left as it was when absent. */
  readonly failures?: string;
}

/**
 * What the bus needs from storage.
 *
 * @typeParam Tx - The transaction type of the caller's own writes
 */
export interface SignalTable<Tx> {
  /**
   * Broadcast and live rows with `dbAt >= lower`, and the database clock read
   * before them, so a cursor taken from it never skips a row.
   *
   * @param lower - Lower bound of `dbAt`
   * @param seen - Ids already delivered here; their rows are not read again
   */
  readFanout(
    lower: number,
    seen?: readonly string[],
  ): Promise<{ readonly rows: readonly SignalRow[]; readonly dbNow: number }>;
  /**
   * Claim the next `once` row of a signal for a subscriber — pending, or in
   * flight with a lapsed lease, not behind an in-flight row of the same
   * ordering key — and mark it in flight with a lease. Rows another claimant
   * holds are skipped. Done in one transaction.
   *
   * @param signal - Signal name
   * @param now - Epoch ms
   * @param subscriberId - Claimant
   * @param leaseMs - Visibility lease
   */
  claimOnce(
    signal: string,
    now: number,
    subscriberId: string,
    leaseMs: number,
  ): Promise<SignalRow | undefined>;
  /**
   * Write markers and messages in one transaction, then wake the other
   * instances.
   *
   * @param writes - Marker key to JSON text
   * @param messages - Messages to enqueue
   */
  commit(writes: ReadonlyMap<string, string>, messages: readonly NewSignalMessage[]): Promise<void>;
  /**
   * Enqueue messages in the caller's transaction. The wake-up goes out when it commits.
   *
   * @param tx - The caller's transaction
   * @param messages - Messages to enqueue
   */
  enqueue(tx: Tx, messages: readonly NewSignalMessage[]): Promise<void>;
  /**
   * Settle a `once` message after an attempt: clears the lease and the holder.
   *
   * @param id - Message id
   * @param settlement - New status, and the failures when they change
   */
  settle(id: string, settlement: SignalSettlement): Promise<void>;
  /**
   * Push the lease of a claim forward while its handler runs. Changes nothing
   * once the message is settled or claimed again.
   *
   * @param id - Message id
   * @param attempts - Attempt number of the claim
   * @param leaseExpiresAt - New lease end, epoch ms
   */
  renewLease(id: string, attempts: number, leaseExpiresAt: number): Promise<void>;
  /**
   * Replace the failure list of a message.
   *
   * @param id - Message id
   * @param failures - JSON text
   */
  setFailures(id: string, failures: string): Promise<void>;
  /**
   * Live rows of a signal, oldest first.
   *
   * @param signal - Signal name
   */
  liveHistory(signal: string): Promise<readonly SignalRow[]>;
  /**
   * Delete one live row.
   *
   * @param id - Message id
   */
  deleteLive(id: string): Promise<void>;
  /**
   * Every row of a signal.
   *
   * @param signal - Signal name
   */
  rowsOf(signal: string): Promise<readonly SignalRow[]>;
  /**
   * Dead rows of a signal.
   *
   * @param signal - Signal name
   */
  deadRows(signal: string): Promise<readonly SignalRow[]>;
  /**
   * One row.
   *
   * @param id - Message id
   */
  byId(id: string): Promise<SignalRow | undefined>;
  /**
   * Replace a payload.
   *
   * @param id - Message id
   * @param payload - JSON text
   */
  setPayload(id: string, payload: string): Promise<void>;
  /**
   * Put a row back in the queue: pending, unlocked, no attempts.
   *
   * @param id - Message id
   * @param availableAt - Epoch ms
   * @param deliveredTo - JSON text of the subscribers it already reached
   */
  requeue(id: string, availableAt: number, deliveredTo: string): Promise<void>;
  /**
   * Delete a dead row.
   *
   * @param id - Message id
   * @param signal - Signal name
   * @returns Rows deleted
   */
  discardDead(id: string, signal: string): Promise<number>;
  /**
   * A write marker.
   *
   * @param key - Marker key
   * @returns JSON text, or `undefined`
   */
  readWrite(key: string): Promise<string | undefined>;
  /**
   * Delete broadcast rows older than a cutoff.
   *
   * @param cutoff - `dbAt` bound, exclusive
   */
  deleteBroadcastBefore(cutoff: number): Promise<void>;
  /**
   * Run `onWake` whenever another instance commits a message. Absent when the
   * storage cannot be woken; the bus then polls.
   *
   * @param onWake - Called on each wake-up
   * @returns Stops listening
   */
  listen?(onWake: () => void): Promise<() => void | Promise<void>>;
  close(): Promise<void>;
}

/** Options of {@link createTableSignalBus}. */
export interface TableSignalBusOptions {
  readonly signals: ReadonlyMap<string, SignalDecl>;
  readonly now?: () => number;
  readonly leaseMs?: number;
  readonly lagMs?: number;
  /** Poll `drain` on this interval (ms) when the table cannot be woken. */
  readonly pollMs?: number;
  /** `once` handlers this process runs at once. */
  readonly concurrency?: number;
  /** How long `quiesce` waits for running handlers. */
  readonly shutdownTimeoutMs?: number;
}

/** {@link SignalBus} plus enrolment in the caller's transaction. */
export type TableSignalBus<Tx> = SignalBus & {
  emitInTransaction(
    tx: Tx,
    signal: string,
    payload?: unknown,
    options?: SignalEmitOptions,
  ): Promise<void>;
};

function rowToMessage(row: SignalRow): SignalMessage {
  const key = row.orderingKey === null || row.orderingKey === "" ? undefined : row.orderingKey;
  const parentRunId =
    row.parentRunId === null || row.parentRunId === "" ? undefined : row.parentRunId;
  return {
    id: row.id,
    signal: row.signal,
    payload: JSON.parse(row.payload),
    ...(key !== undefined ? { key } : {}),
    ...(parentRunId !== undefined ? { parentRunId } : {}),
    ...(row.origin !== null && row.origin !== "" ? { origin: JSON.parse(row.origin) } : {}),
    delivery: row.delivery,
    attempts: row.attempts,
    failures: JSON.parse(row.failures) as SignalFailureReason[],
    createdAt: row.createdAt,
    availableAt: row.availableAt,
    status: row.status,
  };
}

/**
 * Open a signal bus over a table.
 *
 * @param table - Storage
 * @param options - Declarations, clock, lease, lag window, poll interval
 */
export async function createTableSignalBus<Tx>(
  table: SignalTable<Tx>,
  options: TableSignalBusOptions,
): Promise<TableSignalBus<Tx>> {
  const now = options.now ?? (() => Date.now());
  const signals = options.signals;
  const leaseMs = options.leaseMs ?? SIGNAL_DEFAULT_LEASE_MS;
  const lagMs = options.lagMs ?? POSTGRES_SIGNAL_DEFAULT_LAG_MS;
  // Broadcast retention stays strictly longer than the overlap window.
  // Live retention stays on pruneLive (default unbounded).
  const broadcastTtlMs = lagMs + 1_000;
  // A purge scans the table, and `LISTEN` can run a pass per commit: at most one per second.
  const purgeEveryMs = Math.min(1_000, lagMs);
  let purgedAt = Number.NEGATIVE_INFINITY;
  const fansOut = [...signals.values()].some((decl) => decl.delivery !== "once");

  // Best-effort within lagMs. A transaction that commits more than lagMs
  // after its db_at can be missed. Not gap-free ordering. No persisted cursor table.
  let fanoutCursor = 0;
  const fanoutSeen = new Map<string, number>();

  // Start at the current database time so messages committed while this
  // instance was offline are already behind the cursor.
  if (fansOut) {
    const bootSnap = await table.readFanout(Number.MIN_SAFE_INTEGER);
    fanoutCursor = bootSnap.dbNow;
    for (const row of bootSnap.rows) {
      // An older row is never polled again, so there is nothing to remember about it.
      if ((row.dbAt ?? 0) >= bootSnap.dbNow - lagMs) fanoutSeen.set(row.id, bootSnap.dbNow);
    }
  }

  interface Consumer {
    signal: string;
    subscriberId: string;
    handler: SignalHandler;
  }
  const consumers: Consumer[] = [];
  const liveHandlers = new Map<string, Set<LiveHandler>>();
  const deliveredAt: number[] = [];
  const recentLive = new Map<string, unknown[]>();
  const subscriberErrors = new Map<string, number>();
  let unlisten: (() => void | Promise<void>) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  function failureFromError(err: unknown, attempt: number): SignalFailureReason {
    const code =
      err &&
      typeof err === "object" &&
      "code" in err &&
      typeof (err as { code: unknown }).code === "string"
        ? (err as { code: string }).code
        : err instanceof Error && err.name !== "Error"
          ? err.name
          : "handler_error";
    return {
      code,
      message: err instanceof Error ? err.message : String(err),
      at: now(),
      attempt,
    };
  }

  function noteDelivered(): void {
    const t = now();
    deliveredAt.push(t);
    while (deliveredAt.length > 0 && deliveredAt[0]! < t - 1_000) {
      deliveredAt.shift();
    }
  }

  function throughputPerSec(): number {
    const t = now();
    let n = 0;
    for (let i = deliveredAt.length - 1; i >= 0; i--) {
      if (deliveredAt[i]! < t - 1_000) break;
      n += 1;
    }
    return n;
  }

  async function drainQuiet(): Promise<void> {
    if (closed) return;
    try {
      await drain();
    } catch {
      /* ignore during teardown */
    }
  }

  if (typeof table.listen === "function") {
    unlisten = await table.listen(() => {
      void drainQuiet();
    });
  } else if ((options.pollMs ?? 0) > 0) {
    timer = setInterval(() => {
      void drainQuiet();
    }, options.pollMs);
  }

  function requireDecl(name: string): SignalDecl {
    const decl = signals.get(name);
    if (!decl) throw new Error(`Unknown signal: ${name}`);
    return decl;
  }

  function hasSubscriber(name: string): boolean {
    if (consumers.some((c) => c.signal === name)) return true;
    const live = liveHandlers.get(name);
    return live !== undefined && live.size > 0;
  }

  function assertEmitAllowed(name: string): void {
    const decl = requireDecl(name);
    if (decl.optional) return;
    if (hasSubscriber(name)) return;
    throw new OkeError(OKE_ERRORS.ORPHAN_EMIT, {
      flow: "unknown",
      resource: name,
    });
  }

  function newMessage(
    signal: string,
    payload: unknown,
    emitOptions?: SignalEmitOptions,
  ): NewSignalMessage {
    const decl = requireDecl(signal);
    const t = now();
    return {
      id: signalIdempotentId(signal, emitOptions) ?? newId(),
      signal,
      payload: JSON.stringify(payload ?? null),
      orderingKey:
        typeof emitOptions?.key === "string" && emitOptions.key.length > 0 ? emitOptions.key : null,
      delivery: decl.delivery,
      createdAt: t,
      availableAt: t,
      parentRunId:
        typeof emitOptions?.parentRunId === "string" && emitOptions.parentRunId.length > 0
          ? emitOptions.parentRunId
          : null,
      origin: emitOptions?.origin !== undefined ? JSON.stringify(emitOptions.origin) : null,
    };
  }

  async function begin(): Promise<SignalTransaction> {
    let finished = false;
    // Staging is local; commit enrols everything in one transaction.
    const stagedEmits: NewSignalMessage[] = [];
    const stagedWrites = new Map<string, string>();
    let unkeyed = false;

    return {
      async write(key, value) {
        if (finished) throw new Error("transaction finished");
        stagedWrites.set(key, JSON.stringify(value));
      },
      async emit(signal, payload, emitOptions) {
        if (finished) throw new Error("transaction finished");
        assertEmitAllowed(signal);
        // Validate before staging so commit never sees an invalid payload.
        const value = await validateSignalEmitPayload(signal, requireDecl(signal), payload);
        stagedEmits.push(newMessage(signal, value, emitOptions));
        if (emitOptions?.idempotencyKey === undefined) unkeyed = true;
      },
      async commit() {
        if (finished) throw new Error("transaction finished");
        finished = true;
        try {
          await table.commit(stagedWrites, stagedEmits);
        } catch (error) {
          if (stagedEmits.length > 0 && isOutcomeUnknown(error) && error instanceof Error) {
            error.message += unkeyed
              ? " The message may or may not be queued, and it had no idempotencyKey: calling emit again may deliver it twice."
              : " The message may or may not be queued: call emit again with the same idempotencyKey, and it is queued once.";
          }
          throw error;
        }
      },
      async rollback() {
        if (finished) throw new Error("transaction finished");
        finished = true;
        stagedEmits.length = 0;
        stagedWrites.clear();
      },
    };
  }

  /**
   * Enrol emit in an already-open transaction (dual-write fix).
   *
   * @param tx - Caller's transaction
   * @param signal - Signal name
   * @param payload - Payload
   * @param emitOptions - Optional emit options
   */
  async function emitInTransaction(
    tx: Tx,
    signal: string,
    payload?: unknown,
    emitOptions?: SignalEmitOptions,
  ): Promise<void> {
    assertEmitAllowed(signal);
    const value = await validateSignalEmitPayload(signal, requireDecl(signal), payload);
    await table.enqueue(tx, [newMessage(signal, value, emitOptions)]);
  }

  async function emit(
    signal: string,
    payload?: unknown,
    emitOptions?: SignalEmitOptions,
  ): Promise<void> {
    const tx = await begin();
    await tx.emit(signal, payload, emitOptions);
    await tx.commit();
  }

  async function subscribe(
    signal: string,
    subscriberId: string,
    handler: SignalHandler,
  ): Promise<SignalUnsubscribe> {
    requireDecl(signal);
    const entry = { signal, subscriberId, handler };
    consumers.push(entry);
    return () => {
      const i = consumers.indexOf(entry);
      if (i >= 0) consumers.splice(i, 1);
    };
  }

  function live(signal: string, opts?: LiveSubscribeOptions): AsyncIterable<LiveEvent> {
    const decl = requireDecl(signal);
    if (decl.delivery !== "live") {
      throw new Error(`signal "${signal}" is not delivery: "live"`);
    }
    const afterId = opts?.afterId;
    return createLiveIterable(async (emit) => {
      await pruneLive(signal);
      const historyRows = await table.liveHistory(signal);
      const history: LiveEvent[] = historyRows.map((row) => ({
        id: row.id,
        payload: JSON.parse(row.payload),
      }));
      const skipped = skipAfterId(history, afterId);
      if (afterId !== undefined && afterId.length > 0 && !skipped.found) {
        throw new OkeError(LIVE_RESUME_GAP, { signal, afterId });
      }
      let set = liveHandlers.get(signal);
      if (!set) {
        set = new Set();
        liveHandlers.set(signal, set);
      }
      const handler: LiveHandler = (event) => {
        emit(event);
      };
      set.add(handler);
      for (const event of skipped.rest) {
        emit(event);
      }
      return () => {
        set.delete(handler);
      };
    });
  }

  async function checkLiveResume(signal: string, afterId: string): Promise<void> {
    requireDecl(signal);
    await pruneLive(signal);
    const history = await table.liveHistory(signal);
    if (!history.some((row) => row.id === afterId)) {
      throw new OkeError(LIVE_RESUME_GAP, { signal, afterId });
    }
  }

  async function pruneLive(signal: string): Promise<void> {
    const decl = signals.get(signal);
    if (decl?.retention === undefined) return;
    const history = await table.liveHistory(signal);
    const drop = liveIdsToPrune(
      history.map((row) => ({ id: row.id, createdAt: row.createdAt })),
      decl.retention,
      now(),
    );
    for (const id of drop) {
      await table.deleteLive(id);
    }
  }

  async function deliverOnce(
    row: SignalRow,
    consumer: Consumer,
    signal: AbortSignal,
  ): Promise<void> {
    const decl = requireDecl(row.signal);
    const msg = rowToMessage(row);
    try {
      await consumer.handler(msg);
      // Cut at shutdown: left unsettled, so the lease lapses and it runs again.
      if (signal.aborted) return;
      await table.settle(msg.id, { status: "delivered" });
      noteDelivered();
    } catch (err) {
      if (signal.aborted) return;
      const failures = [...msg.failures, failureFromError(err, msg.attempts)];
      if (msg.attempts > decl.retries) {
        await table.settle(msg.id, {
          status: decl.deadLetter ? "dead" : "delivered",
          failures: JSON.stringify(failures),
        });
      } else {
        await table.settle(msg.id, {
          status: "pending",
          failures: JSON.stringify(failures),
        });
      }
    }
  }

  async function drainFanoutPass(): Promise<boolean> {
    // Only `once` signals are declared: there is nothing to poll or to purge.
    if (!fansOut) return false;
    let progress = false;
    const snap = await table.readFanout(fanoutCursor - lagMs, [...fanoutSeen.keys()]);
    const liveSignals = new Set<string>();
    for (const row of snap.rows) {
      const id = row.id;
      if (fanoutSeen.has(id)) continue;
      if (row.delivery === "broadcast") {
        const name = row.signal;
        const subs = consumers.filter((c) => c.signal === name);
        if (subs.length === 0) continue;
        fanoutSeen.set(id, snap.dbNow);
        progress = true;
        const msg = rowToMessage(row);
        for (const consumer of subs) {
          try {
            await consumer.handler(msg);
            noteDelivered();
          } catch (err) {
            const failures = [...msg.failures, failureFromError(err, msg.attempts + 1)];
            const key = `${name}::${consumer.subscriberId}`;
            subscriberErrors.set(key, (subscriberErrors.get(key) ?? 0) + 1);
            await table.setFailures(id, JSON.stringify(failures));
          }
        }
      } else if (row.delivery === "live") {
        fanoutSeen.set(id, snap.dbNow);
        progress = true;
        const name = row.signal;
        liveSignals.add(name);
        const handlers = liveHandlers.get(name);
        const payload = JSON.parse(row.payload);
        if (handlers) {
          const event: LiveEvent = { id, payload };
          for (const h of handlers) await h(event);
        }
        let list = recentLive.get(name);
        if (!list) {
          list = [];
          recentLive.set(name, list);
        }
        list.push(payload);
        while (list.length > 50) list.shift();
        noteDelivered();
      }
    }
    const pruneBefore = snap.dbNow - lagMs;
    for (const [id, seenAt] of fanoutSeen) {
      if (seenAt < pruneBefore) fanoutSeen.delete(id);
    }
    fanoutCursor = snap.dbNow;
    if (snap.dbNow - purgedAt >= purgeEveryMs) {
      purgedAt = snap.dbNow;
      await table.deleteBroadcastBefore(snap.dbNow - broadcastTtlMs);
    }
    for (const name of liveSignals) {
      await pruneLive(name);
    }
    return progress;
  }

  const pool = createOncePool({
    concurrency: resolveSignalConcurrency(options.concurrency),
    leaseMs,
    consumers: () => consumers.filter((c) => signals.get(c.signal)?.delivery === "once"),
    claim: (consumer) => table.claimOnce(consumer.signal, now(), consumer.subscriberId, leaseMs),
    run: deliverOnce,
    renew: (row) => table.renewLease(row.id, row.attempts, now() + leaseMs),
    others: drainFanoutPass,
    describe: (row) => describeSignalJob(row.signal, row.id, row.orderingKey, row.attempts),
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  });

  function drain(): Promise<void> {
    return pool.drain();
  }

  async function deadLetters(signal: string): Promise<readonly DeadLetter[]> {
    const rows = await table.deadRows(signal);
    return rows.map((r) => ({ ...rowToMessage(r), status: "dead" as const }));
  }

  async function statsFor(name: string): Promise<SignalStats | null> {
    const decl = signals.get(name);
    if (!decl) return null;
    const rows = await table.rowsOf(name);
    let pending = 0;
    let inflight = 0;
    let dead = 0;
    let delivered = 0;
    let oldestPending: number | null = null;
    const deadList: DeadLetter[] = [];
    for (const row of rows) {
      if (row.status === "pending") {
        pending += 1;
        if (oldestPending === null || row.createdAt < oldestPending) {
          oldestPending = row.createdAt;
        }
      } else if (row.status === "inflight") {
        inflight += 1;
        if (oldestPending === null || row.createdAt < oldestPending) {
          oldestPending = row.createdAt;
        }
      } else if (row.status === "dead") {
        dead += 1;
        deadList.push({ ...rowToMessage(row), status: "dead" });
      } else if (row.status === "delivered") {
        delivered += 1;
      }
    }
    const subs = consumers.filter((c) => c.signal === name);
    const subscribers = subs.map((c) => {
      let lag = 0;
      for (const row of rows) {
        if (row.delivery !== "broadcast") continue;
        if (row.status === "dead") continue;
        if (fanoutSeen.has(row.id)) continue;
        lag += 1;
      }
      return {
        id: c.subscriberId,
        lag,
        errorCount: subscriberErrors.get(`${name}::${c.subscriberId}`) ?? 0,
      };
    });
    return {
      signal: name,
      delivery: decl.delivery,
      pending,
      inflight,
      dead,
      delivered,
      retries: decl.retries,
      deadLetterEnabled: decl.deadLetter,
      outboxLagMs: oldestPending === null ? null : Math.max(0, now() - oldestPending),
      subscribers,
      connections: liveHandlers.get(name)?.size ?? 0,
      throughputPerSec: throughputPerSec(),
      schema: decl.schema,
      recentLive: [...(recentLive.get(name) ?? [])],
      deadLetters: deadList,
    };
  }

  async function inspect(signal?: string): Promise<readonly SignalStats[]> {
    if (signal) {
      const one = await statsFor(signal);
      return one ? [one] : [];
    }
    const out: SignalStats[] = [];
    for (const name of signals.keys()) {
      const s = await statsFor(name);
      if (s) out.push(s);
    }
    return out;
  }

  async function replay(replayOptions: SignalReplayOptions): Promise<SignalReplayResult> {
    requireDecl(replayOptions.signal);
    const rate = Math.max(1, replayOptions.ratePerSec);
    const intervalMs = Math.floor(1_000 / rate);
    const dead = await deadLetters(replayOptions.signal);
    const ids =
      replayOptions.messageIds && replayOptions.messageIds.length > 0
        ? new Set(replayOptions.messageIds)
        : null;
    const targets = dead.filter((m) => ids === null || ids.has(m.id));
    const results: SignalReplayResult["results"][number][] = [];
    const wouldHaveFired: SignalReplayResult["wouldHaveFired"][number][] = [];
    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < targets.length; i++) {
      if (i > 0 && intervalMs > 0) {
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      const m = targets[i]!;
      const payload =
        replayOptions.payloads?.[m.id] !== undefined ? replayOptions.payloads[m.id] : m.payload;
      if (replayOptions.payloads?.[m.id] !== undefined && !replayOptions.dryRun) {
        await table.setPayload(m.id, JSON.stringify(payload));
      }

      const handlers = consumers.filter((c) => {
        if (c.signal !== m.signal) return false;
        if (replayOptions.subscriberId) return c.subscriberId === replayOptions.subscriberId;
        return true;
      });

      if (handlers.length === 0) {
        results.push({
          id: m.id,
          ok: false,
          error: {
            code: "no_consumer",
            message: "No consumer registered for replay",
          },
        });
        failed += 1;
        continue;
      }

      let ok = true;
      let lastErr: { code: string; message: string } | undefined;
      for (const h of handlers) {
        try {
          const msg = { ...m, payload };
          if (replayOptions.dryRun) {
            const stubbed = await withDryRun(async () => {
              setDryRunMessageId(m.id);
              await h.handler(msg);
            });
            for (const w of stubbed.wouldHaveFired) {
              wouldHaveFired.push({
                kind: w.kind,
                resource: w.resource,
                messageId: w.messageId ?? m.id,
              });
            }
          } else {
            await h.handler(msg);
          }
        } catch (err) {
          if (replayOptions.dryRun && err instanceof DryRunWriteIsolationError) {
            return {
              attempted: 0,
              succeeded: 0,
              failed: 0,
              dryRun: true,
              results: [],
              wouldHaveFired: [],
              refused: {
                code: "dry_run_unsafe",
                reason: err.message,
              },
            };
          }
          ok = false;
          const reason = failureFromError(err, m.attempts + 1);
          lastErr = { code: reason.code, message: reason.message };
          if (!replayOptions.dryRun) {
            await table.setFailures(m.id, JSON.stringify([...m.failures, reason]));
          }
        }
      }

      if (ok) {
        succeeded += 1;
        results.push({ id: m.id, ok: true });
        if (!replayOptions.dryRun) {
          if (replayOptions.subscriberId && m.delivery === "broadcast") {
            const row = await table.byId(m.id);
            const deliveredTo = new Set(JSON.parse(row?.deliveredTo ?? "[]") as string[]);
            deliveredTo.delete(replayOptions.subscriberId);
            await table.requeue(m.id, now(), JSON.stringify([...deliveredTo]));
          } else {
            await table.requeue(m.id, now(), "[]");
          }
        }
      } else {
        failed += 1;
        results.push({ id: m.id, ok: false, error: lastErr });
      }
    }

    return {
      attempted: targets.length,
      succeeded,
      failed,
      dryRun: replayOptions.dryRun,
      results,
      wouldHaveFired,
    };
  }

  async function discard(
    discardOptions: SignalDiscardOptions,
  ): Promise<{ readonly discarded: number }> {
    let discarded = 0;
    for (const id of discardOptions.messageIds) {
      discarded += await table.discardDead(id, discardOptions.signal);
    }
    return { discarded };
  }

  async function getWrite(key: string): Promise<unknown> {
    const value = await table.readWrite(key);
    if (value === undefined) return undefined;
    return JSON.parse(value);
  }

  return {
    driverId: "postgres",
    emit,
    begin,
    subscribe,
    live,
    checkLiveResume,
    drain,
    quiesce: () => pool.quiesce(),
    deadLetters,
    inspect,
    replay,
    discard,
    getWrite,
    async close() {
      closed = true;
      pool.close();
      if (timer !== null) clearInterval(timer);
      await unlisten?.();
      await table.close();
    },
    emitInTransaction,
  };
}
