/**
 * Signal driver contracts — protocol-named (`memory` · `postgres` · `redis` · `nats`).
 */

import type { SignalDelivery } from "../manifest/types.ts";
import type { SignalDecl } from "../elements/signal/declare.ts";
import { OkeError, OKE_ERRORS } from "../kernel/errors.ts";
import {
  isStandardSchema,
  normalizeIssuePath,
  type SchemaInput,
} from "../validation/standard-schema.ts";

/** Protocol ids for signal drivers. */
export type SignalDriverId = "memory" | "postgres" | "redis" | "nats";

/**
 * Typed failure reason preserved on every delivery attempt.
 *
 * Survives into the DLQ so operators can see the full attempt history.
 */
export interface SignalFailureReason {
  /** Machine-readable failure code. */
  readonly code: string;
  /** Human-readable detail. */
  readonly message: string;
  /** Epoch-ms when the attempt failed. */
  readonly at: number;
  /** 1-based attempt number that failed. */
  readonly attempt: number;
}

/**
 * Who caused a job: stored with the message, so every retry runs with the same
 * identity. Scopes are never stored; each attempt re-reads the handler's grants.
 */
export interface SignalOrigin {
  /** Principal id of the emitter (`user-1`, `system:flow-name`, …). */
  readonly principal: string;
  /** Tenant the emitter ran in, or `null`. */
  readonly tenant: string | null;
  /** Request correlation id of the originating request. */
  readonly request: string;
}

/** Envelope handed to a handler with each delivery. */
export interface SignalMeta {
  /** Producer run id (trace chains). */
  readonly parentRunId?: string;
  readonly messageId?: string;
  /** Who caused the job. The same on every retry. */
  readonly origin?: SignalOrigin;
}

/** Options for {@link SignalBus.emit} / {@link SignalTransaction.emit}. */
export interface SignalEmitOptions {
  /** Origin identity. Set automatically by `fx.emit`. */
  readonly origin?: SignalOrigin;
  /**
   * Per-key serialization for `once` delivery.
   *
   * When set, no two messages sharing the same `(signal, key)` are claimed
   * concurrently — the in-flight message's visibility lease is the lock.
   * Omit for pure competing-consumer behavior (no ordering guarantee).
   */
  readonly key?: string;
  /**
   * Names the message, so calling `emit` again does not enqueue it twice.
   *
   * The message id is derived from the tenant, the principal, the signal, and
   * this key, and a second emit with the same four is skipped, payload and all.
   * On `postgres` and `memory` the skip lasts as long as the first message is
   * stored; on `redis` it lasts {@link SignalOpenOptions.idempotencyTtlMs}.
   * Omit the key and every emit is a new message. `nats` throws OKE1241.
   */
  readonly idempotencyKey?: string;
  /**
   * Producer WideEvent / run id for Console trace chains.
   * Set automatically by `fx.emit` when the emitter has a run id.
   */
  readonly parentRunId?: string;
}

/** A durable signal message. */
export interface SignalMessage {
  readonly id: string;
  readonly signal: string;
  readonly payload: unknown;
  /** Optional ordering key from {@link SignalEmitOptions.key}. */
  readonly key?: string;
  /**
   * Producer run id when the emit originated from a Flow execution.
   * Consuming Runs record this as {@link import("../runs/types.ts").WideEvent.parentId}.
   */
  readonly parentRunId?: string;
  /** Origin identity from {@link SignalEmitOptions.origin}. */
  readonly origin?: SignalOrigin;
  readonly delivery: SignalDelivery;
  readonly attempts: number;
  readonly failures: readonly SignalFailureReason[];
  readonly createdAt: number;
  /** Available for claim (once); null while locked / delivered. */
  readonly availableAt: number;
  readonly status: "pending" | "inflight" | "delivered" | "dead";
}

/** Dead-letter entry with full attempt history. */
export interface DeadLetter<T = unknown> extends Omit<SignalMessage, "payload" | "status"> {
  readonly status: "dead";
  readonly payload: T;
}

/** Per-subscriber lag / errors (broadcast physics). */
export interface SignalSubscriberStats {
  /** Stable subscriber id. */
  readonly id: string;
  /** Undelivered message count for this subscriber. */
  readonly lag: number;
  /** Handler failures attributed to this subscriber. */
  readonly errorCount: number;
}

/**
 * Operator-plane snapshot of one signal's live queue state.
 *
 * Reads the real bus — the Console must not reimplement delivery physics.
 */
export interface SignalStats {
  /** Signal name. */
  readonly signal: string;
  /** Delivery physics. */
  readonly delivery: SignalDelivery;
  /** Competing / fan-out pending count. */
  readonly pending: number;
  /** Claimed but not yet acked (`once`). */
  readonly inflight: number;
  /** Dead-letter count. */
  readonly dead: number;
  /** Successfully delivered count. */
  readonly delivered: number;
  /** Declared retry budget. */
  readonly retries: number;
  /** Whether exhausted messages enter the DLQ. */
  readonly deadLetterEnabled: boolean;
  /**
   * Age (ms) of the oldest committed-but-not-yet-relayed/consumed message.
   * Surfaces transactional outbox lag (postgres-default case).
   */
  readonly outboxLagMs: number | null;
  /** Broadcast subscriber rows. */
  readonly subscribers: readonly SignalSubscriberStats[];
  /** Live connection count (`delivery: "live"`). */
  readonly connections: number;
  /** Deliveries completed in the last trailing second. */
  readonly throughputPerSec: number;
  /** Declared payload schema when present. */
  readonly schema: unknown;
  /** Recent live payloads (newest last) for the payload monitor. */
  readonly recentLive: readonly unknown[];
  /** Dead-letter entries with typed per-attempt failures. */
  readonly deadLetters: readonly DeadLetter[];
}

/** Options for {@link SignalBus.replay}. */
export interface SignalReplayOptions {
  /** Signal name. */
  readonly signal: string;
  /** Dead-letter message ids to replay (empty = all dead for the signal). */
  readonly messageIds?: readonly string[];
  /** Broadcast: target a single subscriber. */
  readonly subscriberId?: string;
  /** Max replays per second — never an unthrottled flood. */
  readonly ratePerSec: number;
  /** When true, invoke handlers but leave DLQ rows untouched. */
  readonly dryRun: boolean;
  /** Optional payload overrides keyed by message id (schema form edits). */
  readonly payloads?: Readonly<Record<string, unknown>>;
}

/** Per-message result from a replay / dry-run pass. */
export interface SignalReplayMessageResult {
  readonly id: string;
  readonly ok: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

/** Irreversible effect intercepted during a dry-run replay. */
export interface SignalDryRunStub {
  readonly kind: "send" | "ask" | "embed" | "fetch";
  readonly resource: string;
  readonly messageId?: string;
}

/** Aggregate result of {@link SignalBus.replay}. */
export interface SignalReplayResult {
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly dryRun: boolean;
  readonly results: readonly SignalReplayMessageResult[];
  /**
   * Irreversible effects recorded as "would have fired" during dry-run.
   * Empty for live replay.
   */
  readonly wouldHaveFired: readonly SignalDryRunStub[];
  /**
   * When set, dry-run was refused because a safe stubbed run is impossible
   * for this consumer shape (same refusal spirit as Traces).
   */
  readonly refused?: {
    readonly code: "dry_run_unsafe";
    readonly reason: string;
  };
}

/** Options for {@link SignalBus.discard}. */
export interface SignalDiscardOptions {
  readonly signal: string;
  readonly messageIds: readonly string[];
}

/** Unsubscribe handle. */
export type SignalUnsubscribe = () => void | Promise<void>;

/** Consumer handler for once / broadcast. */
export type SignalHandler = (message: SignalMessage) => void | Promise<void>;

/** One retained or live-pushed event from {@link SignalBus.live}. */
export interface LiveEvent {
  /** Durable message id (SSE `id:`). */
  readonly id: string;
  /** Signal payload. */
  readonly payload: unknown;
}

/** Options for {@link SignalBus.live}. */
export interface LiveSubscribeOptions {
  /**
   * Exclusive SSE cursor — replay events after this id, then continue.
   * Omit for the full retained tape. Unknown / pruned ids throw OKE1210.
   */
  readonly afterId?: string;
}

/** Live subscriber (payload + id). */
export type LiveHandler = (event: LiveEvent) => void | Promise<void>;

/**
 * Transaction that enrols store writes and signal emits atomically.
 *
 * Postgres: emit inserts into the outbox table, in the commit's transaction.
 * Redis / NATS: emit still writes the outbox first; relay runs after commit.
 */
export interface SignalTransaction {
  /**
   * Stage a durable paired write (dual-write proof / chaos tests).
   *
   * @param key - Logical key
   * @param value - Value
   */
  write(key: string, value: unknown): Promise<void>;
  /**
   * Stage an emit into the same transaction.
   *
   * @param signal - Signal name
   * @param payload - Payload
   * @param options - Optional emit options (`key` for per-key once ordering)
   */
  emit(signal: string, payload?: unknown, options?: SignalEmitOptions): Promise<void>;
  /** Commit writes + emits together. */
  commit(): Promise<void>;
  /** Discard the transaction — nothing is visible. */
  rollback(): Promise<void>;
}

/** Default visibility lease for `once` claims (ms). */
export const SIGNAL_DEFAULT_LEASE_MS = 30_000;

/** How long `redis` remembers an `idempotencyKey` unless told otherwise (ms). */
export const SIGNAL_IDEMPOTENCY_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Options when opening a signal bus. */
export interface SignalOpenOptions {
  /** Registered signal declarations (name → decl). */
  readonly signals: ReadonlyMap<string, SignalDecl>;
  /** Clock. */
  readonly now?: () => number;
  /**
   * Visibility lease for `once` claims (ms).
   * Expired `inflight` rows are reclaimed lazily at the next claim.
   * Defaults to {@link SIGNAL_DEFAULT_LEASE_MS}.
   */
  readonly leaseMs?: number;
  /**
   * Durable path for chaos / crash recovery tests.
   * When set, committed state survives process death.
   */
  readonly durablePath?: string;
  /** Injected redis-protocol client (streams + pub/sub). */
  readonly redis?: SignalRedisClientLike;
  /** Injected NATS / JetStream-like client. */
  readonly nats?: SignalNatsClientLike;
  /**
   * Poll `drain` on this interval (ms). The `postgres` bus listens for
   * notifications and reads this as its longest wait.
   */
  readonly pollMs?: number;
  /**
   * Redis `once` consume via a consumer group instead of the process-local
   * outbox. Boot sets this for `drivers.signal: redis`.
   */
  readonly compete?: boolean;
  /**
   * `redis` only: how long a second emit with the same `idempotencyKey` is
   * skipped (ms). Defaults to {@link SIGNAL_IDEMPOTENCY_DEFAULT_TTL_MS}.
   */
  readonly idempotencyTtlMs?: number;
  /** Consumer name inside the redis group. Defaults to `"local"`. */
  readonly consumerId?: string;
  /**
   * `once` handlers this process runs at once, each on a different ordering key.
   * Defaults to 4.
   */
  readonly concurrency?: number;
  /**
   * How long {@link SignalBus.quiesce} waits for running handlers (ms). Then
   * they are aborted and their messages run again after the lease. Default 25 000.
   */
  readonly shutdownTimeoutMs?: number;
}

/**
 * Minimal Redis surface used by the signal redis driver.
 * Streams for `once`, pub/sub for `broadcast` / `live`.
 */
export interface SignalRedisClientLike {
  xadd(key: string, id: string, fields: Record<string, string>): Promise<string>;
  xgroupCreate(
    key: string,
    group: string,
    id: string,
    opts?: { mkstream?: boolean },
  ): Promise<void>;
  xack(key: string, group: string, id: string): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  subscribe(
    channel: string,
    listener: (message: string) => void,
  ): Promise<() => void | Promise<void>>;
}

/** Minimal NATS / JetStream surface. */
export interface SignalNatsClientLike {
  publish(subject: string, data: Uint8Array | string): Promise<void>;
  subscribe(
    subject: string,
    opts: {
      queue?: string;
      callback: (data: Uint8Array) => void | Promise<void>;
    },
  ): Promise<() => void>;
}

/** Open signal bus from a driver. */
export interface SignalBus {
  readonly driverId: SignalDriverId;
  /**
   * Emit outside a transaction (auto-commits a one-shot txn).
   *
   * @param signal - Signal name
   * @param payload - Payload
   * @param options - Optional emit options (`key` for per-key once ordering)
   */
  emit(signal: string, payload?: unknown, options?: SignalEmitOptions): Promise<void>;
  /** Begin a transaction that enrols writes + emits. */
  begin(): Promise<SignalTransaction>;
  /**
   * Subscribe a competing / fan-out consumer.
   *
   * @param signal - Signal name
   * @param subscriberId - Stable subscriber id (exactly-once per id for once)
   * @param handler - Message handler
   */
  subscribe(
    signal: string,
    subscriberId: string,
    handler: SignalHandler,
  ): Promise<SignalUnsubscribe>;
  /**
   * Client-subscribable live feed.
   *
   * Replays retained history, then yields new events until the iterator
   * returns. `delivery` must be `"live"`. `afterId` skips through that
   * id (exclusive); unknown or pruned ids throw OKE1210.
   *
   * @param signal - Signal name
   * @param opts - Optional resume cursor
   */
  live(signal: string, opts?: LiveSubscribeOptions): AsyncIterable<LiveEvent>;
  /**
   * Validate a live resume cursor without waiting for new events.
   *
   * Prunes the tape first. Throws OKE1210 when `afterId` is absent.
   *
   * @param signal - Signal name
   * @param afterId - SSE cursor
   */
  checkLiveResume(signal: string, afterId: string): Promise<void>;
  /**
   * Process pending work until idle (deterministic tests).
   */
  drain(): Promise<void>;
  /**
   * Stop claiming `once` messages and resolve when the running handlers have
   * settled, or at `shutdownTimeoutMs`. Shutdown calls it before it releases
   * leases and closes stores.
   */
  quiesce?(): Promise<void>;
  /**
   * Inspect dead-letter queue for a signal.
   *
   * @param signal - Signal name
   */
  deadLetters(signal: string): Promise<readonly DeadLetter[]>;
  /**
   * Operator inspect — queue depths, subscribers, outbox lag, DLQ.
   *
   * @param signal - Optional name; omit for every registered signal
   */
  inspect(signal?: string): Promise<readonly SignalStats[]>;
  /**
   * Replay dead letters at a controlled rate (or dry-run without mutating).
   *
   * @param options - Target messages, rate, dry-run, payload overrides
   */
  replay(options: SignalReplayOptions): Promise<SignalReplayResult>;
  /**
   * Permanently discard dead-letter messages.
   *
   * @param options - Signal + message ids
   */
  discard(options: SignalDiscardOptions): Promise<{ readonly discarded: number }>;
  /**
   * Read a durable paired write (post-commit / post-recovery).
   *
   * @param key - Key written via {@link SignalTransaction.write}
   */
  getWrite(key: string): Promise<unknown>;
  /** Close the bus. */
  close(): Promise<void>;
}

/** Signal driver factory. */
export interface SignalDriver {
  readonly id: SignalDriverId;
  /**
   * Open a bus.
   *
   * @param options - Declarations and injected clients
   */
  open(options: SignalOpenOptions): Promise<SignalBus>;
}

/**
 * The message id of a keyed emit: the same for the same tenant, principal,
 * signal, and {@link SignalEmitOptions.idempotencyKey}.
 *
 * @param signal - Signal name
 * @param options - Emit options
 * @returns `undefined` without a key
 * @throws TypeError when the key is not a non-empty string
 */
export function signalIdempotentId(
  signal: string,
  options: SignalEmitOptions | undefined,
): string | undefined {
  const key: unknown = options?.idempotencyKey;
  if (key === undefined) return undefined;
  if (typeof key !== "string" || key.length === 0) {
    throw new TypeError(`emit "${signal}": idempotencyKey must be a non-empty string`);
  }
  const { tenant = null, principal = "" } = options?.origin ?? {};
  const scope = JSON.stringify([tenant, principal, signal, key]);
  return `idk_${new Bun.CryptoHasher("sha256").update(scope).digest("base64url")}`;
}

/**
 * Validate an emit payload against the signal declaration's Standard Schema.
 *
 * @param name - Signal name (for OKE1250)
 * @param decl - Declared signal
 * @param payload - Raw emit payload
 */
export async function validateSignalEmitPayload(
  name: string,
  decl: SignalDecl,
  payload: unknown,
): Promise<unknown> {
  const schema = decl.schema as SchemaInput | undefined;
  if (schema === undefined || schema === null || !isStandardSchema(schema)) {
    return payload ?? null;
  }
  const result = await schema["~standard"].validate(payload ?? null);
  if (!result.issues) return result.value;
  const detail =
    result.issues
      .map((i) => {
        const path = normalizeIssuePath(i.path);
        return path.length > 0 ? `${path.join(".")}: ${i.message}` : i.message;
      })
      .join("; ") || "invalid payload";
  throw new OkeError(OKE_ERRORS.SIGNAL_SCHEMA, { resource: name, detail });
}
