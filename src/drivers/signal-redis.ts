/**
 * `redis` signal driver — throughput path with internal outbox relay.
 *
 * Emit still enrols in a transactional outbox (semantics never regress).
 * After commit, a relay pushes to Redis Streams (`once`) or pub/sub
 * (`broadcast` / `live`). With `compete: true`, `once` delivery reads a
 * consumer group and settles with `XACK`; which entry may run is decided by one
 * script ({@link CLAIM_SCRIPT}), and `signal-pool.ts` runs the claims side by
 * side, as for postgres. Broadcast and live stay on the outbox plus pub/sub.
 *
 * A keyed emit goes through {@link EMIT_ONCE_SCRIPT}: the send and the record
 * of the key are one step, so a second emit with the key sends nothing for
 * `idempotencyTtlMs`, whichever instance it comes from. The local outbox follows
 * the script's answer.
 *
 * Production bind: {@link createBunSignalRedisClient} (typed `publish` /
 * `subscribe` / `xadd` / `xgroup` on Bun ≥1.4, scripts through `EVAL`).
 */

import { createSignalEngine, type MutMessage } from "./signal-engine.ts";
import { createOncePool, describeSignalJob, resolveSignalConcurrency } from "./signal-pool.ts";
import { createLiveIterable } from "./signal-live-iter.ts";
import {
  SIGNAL_DEFAULT_LEASE_MS,
  SIGNAL_IDEMPOTENCY_DEFAULT_TTL_MS,
  type DeadLetter,
  type LiveEvent,
  type SignalBus,
  type SignalDriver,
  type SignalFailureReason,
  type SignalHandler,
  type SignalOpenOptions,
  type SignalRedisClientLike,
} from "./signal-types.ts";

/** Drop group consumers idle at least this long when their PEL is empty. */
const CONSUMER_IDLE_RETENTION_MS = 86_400_000;

const STREAM_GROUP = "oke";

/**
 * Unacknowledged entries one claim looks at. Past it, a claim delivers nothing
 * new, so a backlog of one hot key stays bounded in the pending list.
 */
const CLAIM_SCAN_LIMIT = 10_000;

/**
 * Claim the next `once` entry of a stream, atomically. The rule is the postgres
 * claim query's: the oldest unsettled entry that nobody holds a live lease on
 * and whose ordering key no leased entry has. A failed entry keeps its place in
 * the stream, so its retry stays ahead of the next message of its key.
 *
 * Unsettled entries are the group's pending list, then the entries not yet read.
 *
 * KEYS: stream, leases (id → lease end), attempts (id → count).
 * ARGV: group, consumer, now, lease ms, scan limit.
 * Returns `[id, fields, attempt]`, or nothing.
 */
const CLAIM_SCRIPT = `
local group, consumer = ARGV[1], ARGV[2]
local now, lease, limit = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local held = {}
local function claim(id, fields)
  local key
  for i = 1, #fields, 2 do
    if fields[i] == 'orderingKey' then key = fields[i + 1] end
  end
  local untilMs = redis.call('HGET', KEYS[2], id)
  if untilMs and tonumber(untilMs) > now then
    if key then held[key] = true end
    return nil
  end
  if key and held[key] then return nil end
  redis.call('HSET', KEYS[2], id, now + lease)
  redis.call('XCLAIM', KEYS[1], group, consumer, 0, id, 'JUSTID')
  return { id, fields, redis.call('HINCRBY', KEYS[3], id, 1) }
end
local scanned = 0
local from = '-'
while true do
  local page = redis.call('XPENDING', KEYS[1], group, from, '+', 100)
  for _, pending in ipairs(page) do
    local id = pending[1]
    local entry = redis.call('XRANGE', KEYS[1], id, id)[1]
    if entry then
      local claimed = claim(id, entry[2])
      if claimed then return claimed end
    else
      redis.call('XACK', KEYS[1], group, id)
    end
    scanned = scanned + 1
  end
  if #page < 100 then break end
  from = '(' .. page[#page][1]
end
while scanned < limit do
  local reply = redis.call('XREADGROUP', 'GROUP', group, consumer, 'COUNT', 1, 'STREAMS', KEYS[1], '>')
  if not reply then break end
  local entry = reply[1][2][1]
  if not entry then break end
  local claimed = claim(entry[1], entry[2])
  if claimed then return claimed end
  scanned = scanned + 1
end
return false
`;

/**
 * Send a keyed message unless its key was sent already, atomically. The key is
 * recorded last: a script is not rolled back, so a failed send must not leave it.
 *
 * KEYS: guard, stream. ARGV: owner, ttl ms, channel (empty for a stream entry),
 * then the channel body or the stream field pairs.
 * Returns 1 when it sent, 2 when this owner sent it before, 0 when another did.
 */
const EMIT_ONCE_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if owner then return owner == ARGV[1] and 2 or 0 end
if ARGV[3] == '' then
  redis.call('XADD', KEYS[2], '*', unpack(ARGV, 4))
else
  redis.call('PUBLISH', ARGV[3], ARGV[4])
end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1
`;

/** Push a lease forward while its attempt still holds it. KEYS as above; ARGV: group, consumer, id, attempt, lease end. */
const RENEW_SCRIPT = `
if redis.call('HGET', KEYS[3], ARGV[3]) ~= ARGV[4] or redis.call('HEXISTS', KEYS[2], ARGV[3]) == 0 then
  return 0
end
redis.call('HSET', KEYS[2], ARGV[3], ARGV[5])
redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[2], 0, ARGV[3], 'JUSTID')
return 1
`;

/** Give a failed attempt back: the entry stays where it is, claimable at once. */
const RELEASE_SCRIPT = `
if redis.call('HGET', KEYS[3], ARGV[1]) == ARGV[2] then
  redis.call('HDEL', KEYS[2], ARGV[1])
end
return 1
`;

/**
 * Acknowledge an entry and forget its lease and attempts, adding the dead
 * letter in the same step when there is one.
 *
 * KEYS: stream, leases, attempts, dead stream. ARGV: group, id, dead-letter field pairs.
 */
const SETTLE_SCRIPT = `
if #ARGV > 2 then redis.call('XADD', KEYS[4], '*', unpack(ARGV, 3)) end
redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
redis.call('HDEL', KEYS[2], ARGV[2])
redis.call('HDEL', KEYS[3], ARGV[2])
return 1
`;

/** Bun 1.4 typed stream methods — `@types/bun` may lag the runtime. */
interface BunRedisStreams {
  xadd(key: string, ...args: (string | number)[]): Promise<unknown>;
  xack(key: string, group: string, id: string): Promise<unknown>;
  xgroup(subcommand: string, ...args: (string | number)[]): Promise<unknown>;
  xrange(key: string, start: string, end: string): Promise<unknown>;
  xinfo(subcommand: string, ...args: (string | number)[]): Promise<unknown>;
}

interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/** One row from `XINFO CONSUMERS`. */
interface RedisConsumerInfo {
  readonly name: string;
  readonly pending: number;
  readonly idle: number;
}

/** A claimed `once` entry. */
interface ClaimedEntry extends StreamEntry {
  /** 1-based delivery attempt. */
  readonly attempt: number;
}

/** A keyed message for {@link EMIT_ONCE_SCRIPT}. */
type KeyedSend = {
  readonly id: string;
  readonly signal: string;
  /** Names the bus that sends, to tell its own earlier send from another's. */
  readonly owner: string;
  readonly ttlMs: number;
  readonly now: number;
} & (
  | { readonly fields: Record<string, string> }
  | { readonly channel: string; readonly body: string }
);

/** Who sent the key: this call, an earlier one of this bus, or another bus. */
type KeyedSendResult = "sent" | "mine" | "other";

/**
 * The commands the signal bus uses on top of {@link SignalRedisClientLike}.
 * Implemented by {@link createBunSignalRedisClient} and {@link createSignalRedisFake}.
 */
interface SignalRedisWire extends SignalRedisClientLike {
  /** {@link EMIT_ONCE_SCRIPT}. */
  emitOnce(send: KeyedSend): Promise<KeyedSendResult>;
  /** {@link CLAIM_SCRIPT}. */
  claim(
    signal: string,
    consumer: string,
    now: number,
    leaseMs: number,
  ): Promise<ClaimedEntry | undefined>;
  /** {@link RENEW_SCRIPT}. */
  renew(
    signal: string,
    consumer: string,
    id: string,
    attempt: number,
    leaseUntil: number,
  ): Promise<void>;
  /** {@link RELEASE_SCRIPT}. */
  release(signal: string, id: string, attempt: number): Promise<void>;
  /** {@link SETTLE_SCRIPT}. */
  settle(signal: string, id: string, deadLetter?: Record<string, string>): Promise<void>;
  xrange(key: string): Promise<StreamEntry[]>;
  xinfoConsumers(key: string, group: string): Promise<RedisConsumerInfo[]>;
  xgroupDelConsumer(key: string, group: string, consumer: string): Promise<void>;
  close(): Promise<void>;
}

/** Pub/sub body published for `broadcast` / `live`. */
interface SignalPubEnvelope {
  readonly __oke_env: 1;
  readonly id: string;
  readonly origin: string;
  readonly payload: unknown;
}

function bunStreams(redis: Bun.RedisClient): BunRedisStreams {
  return redis as unknown as BunRedisStreams;
}

function asWire(client: SignalRedisClientLike): SignalRedisWire {
  return client as SignalRedisWire;
}

function streamKey(name: string): string {
  return `oke:signal:${name}`;
}

function attemptsKey(name: string): string {
  return `oke:signal:attempts:${name}`;
}

function leaseKey(name: string): string {
  return `oke:signal:lease:${name}`;
}

function deadKey(name: string): string {
  return `oke:signal:dead:${name}`;
}

function guardKey(id: string): string {
  return `oke:signal:idem:${id}`;
}

function bcastChannel(name: string): string {
  return `oke:signal:bcast:${name}`;
}

function liveChannel(name: string): string {
  return `oke:signal:live:${name}`;
}

function parseFields(flat: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  if (!Array.isArray(flat)) return fields;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const key = flat[i];
    const value = flat[i + 1];
    if (key === undefined || value === undefined) continue;
    fields[String(key)] = String(value);
  }
  return fields;
}

function parseEntry(entry: unknown): StreamEntry | undefined {
  if (!Array.isArray(entry) || entry.length < 2) return undefined;
  const id = entry[0];
  if (id === undefined || typeof id === "object") return undefined;
  return { id: String(id), fields: parseFields(entry[1]) };
}

function parseEntryList(entries: unknown): StreamEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: StreamEntry[] = [];
  for (const entry of entries) {
    const parsed = parseEntry(entry);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseXinfoConsumers(reply: unknown): RedisConsumerInfo[] {
  if (!Array.isArray(reply)) return [];
  const out: RedisConsumerInfo[] = [];
  for (const row of reply) {
    if (row !== null && typeof row === "object" && !Array.isArray(row)) {
      const rec = row as Record<string, unknown>;
      if (typeof rec.name !== "string") continue;
      out.push({
        name: rec.name,
        pending: Number(rec.pending ?? 0),
        idle: Number(rec.idle ?? 0),
      });
      continue;
    }
    if (!Array.isArray(row)) continue;
    const fields: Record<string, string> = {};
    for (let i = 0; i + 1 < row.length; i += 2) {
      const key = row[i];
      const value = row[i + 1];
      if (key === undefined || value === undefined) continue;
      fields[String(key)] = String(value);
    }
    const name = fields.name;
    if (name === undefined) continue;
    out.push({
      name,
      pending: Number(fields.pending ?? 0),
      idle: Number(fields.idle ?? 0),
    });
  }
  return out;
}

function isPubEnvelope(value: unknown): value is SignalPubEnvelope {
  return (
    value !== null && typeof value === "object" && !Array.isArray(value) && "__oke_env" in value
  );
}

/**
 * Decode a pub/sub body.
 *
 * `own` marks an envelope of this instance: the local outbox delivers those.
 * A body with no `__oke_env` is a legacy raw payload.
 *
 * @param raw - Published string
 * @param origin - This instance id
 */
function decodePublished(
  raw: string,
  origin: string,
): { id: string; payload: unknown; own?: boolean } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (isPubEnvelope(parsed)) {
    const id =
      typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : crypto.randomUUID();
    return { id, payload: parsed.payload ?? null, own: parsed.origin === origin };
  }
  return { id: crypto.randomUUID(), payload: parsed };
}

function pubBody(id: string, origin: string, payload: unknown): string {
  const envelope: SignalPubEnvelope = {
    __oke_env: 1,
    id,
    origin,
    payload: payload ?? null,
  };
  return JSON.stringify(envelope);
}

function parseFailures(raw: string | undefined): SignalFailureReason[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: SignalFailureReason[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.code !== "string" || typeof rec.message !== "string") continue;
      if (typeof rec.at !== "number" || typeof rec.attempt !== "number") continue;
      out.push({ code: rec.code, message: rec.message, at: rec.at, attempt: rec.attempt });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Bind {@link Bun.RedisClient} to {@link SignalRedisClientLike}.
 *
 * Streams use typed `xadd` / `xgroup` / `xack` (Bun ≥1.4), the claim and settle
 * steps run as scripts through `EVAL`, and pub/sub uses typed `publish` /
 * `subscribe`. `close` closes connections this helper opened.
 *
 * @param url - Optional Redis URL. Omit to use the shared `Bun.redis` client.
 */
export function createBunSignalRedisClient(url?: string): SignalRedisClientLike {
  const dedicated = url !== undefined;
  const redis = dedicated ? new Bun.RedisClient(url) : Bun.redis;
  /** Subscribe blocks a connection — keep a dedicated client. */
  let sub: InstanceType<typeof Bun.RedisClient> | undefined;

  function subClient(): InstanceType<typeof Bun.RedisClient> {
    if (!sub) {
      sub = dedicated ? new Bun.RedisClient(url) : new Bun.RedisClient();
    }
    return sub;
  }

  const streams = () => bunStreams(redis);
  const script = (body: string, keys: readonly string[], args: readonly (string | number)[]) =>
    redis.send("EVAL", [body, String(keys.length), ...keys, ...args.map(String)]);

  const api = {
    async emitOnce(send: KeyedSend): Promise<KeyedSendResult> {
      const message =
        "channel" in send ? [send.channel, send.body] : ["", ...Object.entries(send.fields).flat()];
      const reply = Number(
        await script(
          EMIT_ONCE_SCRIPT,
          [guardKey(send.id), streamKey(send.signal)],
          [send.owner, send.ttlMs, ...message],
        ),
      );
      return reply === 1 ? "sent" : reply === 2 ? "mine" : "other";
    },
    async xadd(key: string, id: string, fields: Record<string, string>): Promise<string> {
      const pairs: string[] = [];
      for (const [k, v] of Object.entries(fields)) {
        pairs.push(k, v);
      }
      return String(await streams().xadd(key, id, ...pairs));
    },
    async xgroupCreate(
      key: string,
      group: string,
      id: string,
      opts?: { mkstream?: boolean },
    ): Promise<void> {
      const extra = opts?.mkstream ? (["MKSTREAM"] as const) : [];
      try {
        await streams().xgroup("CREATE", key, group, id, ...extra);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/BUSYGROUP/i.test(msg)) throw err;
      }
    },
    async xack(key: string, group: string, id: string): Promise<number> {
      return Number(await streams().xack(key, group, id));
    },
    async claim(
      signal: string,
      consumer: string,
      now: number,
      leaseMs: number,
    ): Promise<ClaimedEntry | undefined> {
      const reply = await script(
        CLAIM_SCRIPT,
        [streamKey(signal), leaseKey(signal), attemptsKey(signal)],
        [STREAM_GROUP, consumer, now, leaseMs, CLAIM_SCAN_LIMIT],
      );
      if (!Array.isArray(reply)) return undefined;
      const entry = parseEntry(reply);
      return entry === undefined ? undefined : { ...entry, attempt: Number(reply[2]) };
    },
    async renew(
      signal: string,
      consumer: string,
      id: string,
      attempt: number,
      leaseUntil: number,
    ): Promise<void> {
      await script(
        RENEW_SCRIPT,
        [streamKey(signal), leaseKey(signal), attemptsKey(signal)],
        [STREAM_GROUP, consumer, id, attempt, leaseUntil],
      );
    },
    async release(signal: string, id: string, attempt: number): Promise<void> {
      await script(
        RELEASE_SCRIPT,
        [streamKey(signal), leaseKey(signal), attemptsKey(signal)],
        [id, attempt],
      );
    },
    async settle(signal: string, id: string, deadLetter?: Record<string, string>): Promise<void> {
      await script(
        SETTLE_SCRIPT,
        [streamKey(signal), leaseKey(signal), attemptsKey(signal), deadKey(signal)],
        [STREAM_GROUP, id, ...Object.entries(deadLetter ?? {}).flat()],
      );
    },
    async xrange(key: string): Promise<StreamEntry[]> {
      return parseEntryList(await streams().xrange(key, "-", "+"));
    },
    async xinfoConsumers(key: string, group: string): Promise<RedisConsumerInfo[]> {
      try {
        return parseXinfoConsumers(await streams().xinfo("CONSUMERS", key, group));
      } catch {
        return [];
      }
    },
    async xgroupDelConsumer(key: string, group: string, consumer: string): Promise<void> {
      await streams().xgroup("DELCONSUMER", key, group, consumer);
    },
    async publish(channel: string, message: string): Promise<number> {
      return redis.publish(channel, message);
    },
    async subscribe(channel: string, listener: (message: string) => void): Promise<() => void> {
      const client = subClient();
      await client.subscribe(channel, (message) => {
        listener(message);
      });
      // Awaited by the bus before the connection closes. A lost connection has
      // already dropped the subscription, so that rejection is not an error.
      return () =>
        client.unsubscribe(channel).then(
          () => {},
          () => {},
        );
    },
    async close(): Promise<void> {
      sub?.close();
      sub = undefined;
      if (dedicated) redis.close();
    },
  };

  return api;
}

/**
 * In-memory redis-protocol fake for signal streams + pub/sub.
 *
 * `claim`, `renew`, `release`, `settle` and `emitOnce` follow the scripts the
 * Bun client sends; leases and key windows are judged by the `now` the bus passes.
 */
export function createSignalRedisFake(): SignalRedisClientLike & {
  readonly streams: Map<string, Array<{ id: string; fields: Record<string, string> }>>;
  readonly published: Array<{ channel: string; message: string }>;
} {
  const streams = new Map<string, Array<{ id: string; fields: Record<string, string> }>>();
  /** Per stream: ids not acknowledged yet (a subset of the stream, in stream order). */
  const acked = new Map<string, Set<string>>();
  const leases = new Map<string, number>();
  const attempts = new Map<string, number>();
  const subs = new Map<string, Set<(message: string) => void | Promise<void>>>();
  const published: Array<{ channel: string; message: string }> = [];
  const guards = new Map<string, { owner: string; until: number }>();
  let seq = 0;

  function ackedOf(key: string): Set<string> {
    let set = acked.get(key);
    if (!set) {
      set = new Set();
      acked.set(key, set);
    }
    return set;
  }
  const slot = (signal: string, id: string): string => `${signal}\0${id}`;

  const api = {
    streams,
    published,
    async emitOnce(send: KeyedSend): Promise<KeyedSendResult> {
      const guard = guards.get(guardKey(send.id));
      if (guard && guard.until > send.now) return guard.owner === send.owner ? "mine" : "other";
      // Recorded before the send here, so a listener that emits again sees it.
      guards.set(guardKey(send.id), { owner: send.owner, until: send.now + send.ttlMs });
      if ("channel" in send) await api.publish(send.channel, send.body);
      else await api.xadd(streamKey(send.signal), "*", send.fields);
      return "sent";
    },
    async xadd(key: string, id: string, fields: Record<string, string>): Promise<string> {
      let list = streams.get(key);
      if (!list) {
        list = [];
        streams.set(key, list);
      }
      const realId = id === "*" ? `${Date.now()}-${seq++}` : id;
      list.push({ id: realId, fields: { ...fields } });
      return realId;
    },
    async xgroupCreate(
      key: string,
      _group: string,
      _id: string,
      opts?: { mkstream?: boolean },
    ): Promise<void> {
      if (opts?.mkstream && !streams.has(key)) streams.set(key, []);
    },
    async xack(key: string, _group: string, id: string): Promise<number> {
      const set = ackedOf(key);
      if (set.has(id)) return 0;
      set.add(id);
      return 1;
    },
    async claim(
      signal: string,
      _consumer: string,
      now: number,
      leaseMs: number,
    ): Promise<ClaimedEntry | undefined> {
      const key = streamKey(signal);
      const done = ackedOf(key);
      const held = new Set<string>();
      for (const entry of streams.get(key) ?? []) {
        if (done.has(entry.id)) continue;
        const orderingKey = entry.fields.orderingKey;
        const id = slot(signal, entry.id);
        if ((leases.get(id) ?? 0) > now) {
          if (orderingKey !== undefined) held.add(orderingKey);
          continue;
        }
        if (orderingKey !== undefined && held.has(orderingKey)) continue;
        leases.set(id, now + leaseMs);
        const attempt = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, attempt);
        return { id: entry.id, fields: { ...entry.fields }, attempt };
      }
      return undefined;
    },
    async renew(
      signal: string,
      _consumer: string,
      id: string,
      attempt: number,
      leaseUntil: number,
    ): Promise<void> {
      const at = slot(signal, id);
      if (attempts.get(at) === attempt && leases.has(at)) leases.set(at, leaseUntil);
    },
    async release(signal: string, id: string, attempt: number): Promise<void> {
      const at = slot(signal, id);
      if (attempts.get(at) === attempt) leases.delete(at);
    },
    async settle(signal: string, id: string, deadLetter?: Record<string, string>): Promise<void> {
      if (deadLetter) await api.xadd(deadKey(signal), "*", deadLetter);
      await api.xack(streamKey(signal), STREAM_GROUP, id);
      leases.delete(slot(signal, id));
      attempts.delete(slot(signal, id));
    },
    async xrange(key: string): Promise<StreamEntry[]> {
      const list = streams.get(key) ?? [];
      return list.map((entry) => ({ id: entry.id, fields: { ...entry.fields } }));
    },
    async xinfoConsumers(): Promise<RedisConsumerInfo[]> {
      return [];
    },
    async xgroupDelConsumer(): Promise<void> {},
    async publish(channel: string, message: string): Promise<number> {
      published.push({ channel, message });
      const set = subs.get(channel);
      if (!set) return 0;
      const listeners: Array<(message: string) => void | Promise<void>> = [];
      for (const fn of set) listeners.push(fn);
      for (const fn of listeners) await fn(message);
      return set.size;
    },
    async subscribe(channel: string, listener: (message: string) => void): Promise<() => void> {
      let set = subs.get(channel);
      if (!set) {
        set = new Set();
        subs.set(channel, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    async close(): Promise<void> {},
  };

  return api;
}

/**
 * Open a redis signal bus (outbox + relay).
 *
 * @param options - Declarations / redis client / durable outbox path
 */
export async function openRedisSignal(options: SignalOpenOptions): Promise<SignalBus> {
  // Same DI shape as postgres/redis/s3: inject a client in tests; production
  // binds Bun.redis (Streams via the typed client).
  const redis = options.redis ?? createBunSignalRedisClient();
  const wire = asWire(redis);
  const ownsClient = options.redis === undefined;
  const idempotencyTtlMs = options.idempotencyTtlMs ?? SIGNAL_IDEMPOTENCY_DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(idempotencyTtlMs) || idempotencyTtlMs <= 0) {
    throw new TypeError("signal idempotencyTtlMs must be a positive whole number of milliseconds");
  }
  /** Keyed messages whose send got no answer: the outbox does not have them yet. */
  const unanswered = new Map<string, Readonly<MutMessage>>();
  const sender = crypto.randomUUID();
  const outbox = await createSignalEngine("redis", options, { admit: sendKeyed });
  const compete = options.compete === true;
  const onceHandlers = new Map<string, SignalHandler[]>();
  const remoteHandlers = new Map<string, SignalHandler[]>();
  const liveEmitters = new Map<string, Set<(event: LiveEvent) => void>>();
  const now = options.now ?? (() => Date.now());
  const leaseMs = options.leaseMs ?? SIGNAL_DEFAULT_LEASE_MS;
  const consumerName = options.consumerId ?? "local";
  const origin = options.consumerId ?? crypto.randomUUID();
  const channelUnsubs: Array<() => void | Promise<void>> = [];

  if (compete) {
    for (const [name, decl] of options.signals) {
      if (decl.delivery !== "once") continue;
      await outbox.subscribe(name, "oke-relay-ack", async () => {});
    }
  }

  function liveSet(name: string): Set<(event: LiveEvent) => void> {
    let set = liveEmitters.get(name);
    if (!set) {
      set = new Set();
      liveEmitters.set(name, set);
    }
    return set;
  }

  /** This bus's own unanswered message is out: give it to the local subscribers. */
  async function recover(id: string): Promise<void> {
    const message = unanswered.get(id);
    if (message === undefined) return;
    unanswered.delete(id);
    await outbox.accept(message);
  }

  async function deliverPub(
    signalName: string,
    delivery: "broadcast" | "live",
    raw: string,
  ): Promise<void> {
    const incoming = decodePublished(raw, origin);
    if (!incoming) return;
    if (incoming.own) return recover(incoming.id);
    if (delivery === "live") {
      const emitters = liveEmitters.get(signalName);
      if (!emitters) return;
      for (const emit of emitters) {
        emit({ id: incoming.id, payload: incoming.payload });
      }
      return;
    }
    const at = now();
    const handlers = remoteHandlers.get(signalName) ?? [];
    for (const handler of handlers) {
      try {
        await handler({
          id: incoming.id,
          signal: signalName,
          payload: incoming.payload,
          delivery: "broadcast",
          attempts: 1,
          failures: [],
          createdAt: at,
          availableAt: at,
          status: "inflight",
        });
      } catch {
        /* One subscriber's error must not drop the relay. */
      }
    }
  }

  for (const [name, decl] of options.signals) {
    if (decl.delivery === "broadcast") {
      channelUnsubs.push(
        await redis.subscribe(bcastChannel(name), (message) => {
          return deliverPub(name, "broadcast", message);
        }),
      );
    } else if (decl.delivery === "live") {
      channelUnsubs.push(
        await redis.subscribe(liveChannel(name), (message) => {
          return deliverPub(name, "live", message);
        }),
      );
    }
  }

  async function reapIdleConsumers(key: string, selfName: string): Promise<void> {
    try {
      const rows = await wire.xinfoConsumers(key, STREAM_GROUP);
      for (const row of rows) {
        if (row.name === selfName) continue;
        if (row.pending !== 0) continue;
        if (row.idle < CONSUMER_IDLE_RETENTION_MS) continue;
        await wire.xgroupDelConsumer(key, STREAM_GROUP, row.name);
      }
    } catch {
      /* Consumer cleanup is best-effort. */
    }
  }

  async function readDeadLetters(name: string): Promise<DeadLetter[]> {
    const rows = await wire.xrange(deadKey(name));
    const out: DeadLetter[] = [];
    for (const row of rows) {
      let payload: unknown = null;
      try {
        payload = JSON.parse(row.fields.payload ?? "null");
      } catch {
        payload = null;
      }
      const at = Number(row.fields.createdAt ?? now());
      out.push({
        id: row.fields.id ?? row.id,
        signal: name,
        payload,
        delivery: "once",
        ...(row.fields.orderingKey !== undefined ? { key: row.fields.orderingKey } : {}),
        attempts: Number(row.fields.attempts ?? 0),
        failures: parseFailures(row.fields.failures),
        createdAt: at,
        availableAt: at,
        status: "dead",
      });
    }
    return out;
  }

  /** A claimed entry on its way through the pool. */
  interface OnceJob extends ClaimedEntry {
    readonly signal: string;
  }
  /** One `subscribe` of a `once` signal. */
  interface OnceConsumer {
    readonly signal: string;
    readonly handler: SignalHandler;
  }

  async function deliverOnce(
    job: OnceJob,
    consumer: OnceConsumer,
    abort: AbortSignal,
  ): Promise<void> {
    const decl = options.signals.get(job.signal)!;
    let payload: unknown = null;
    try {
      payload = JSON.parse(job.fields.payload ?? "null");
    } catch {
      payload = null;
    }
    const at = now();
    const key = job.fields.orderingKey;
    try {
      await consumer.handler({
        id: job.id,
        signal: job.signal,
        payload,
        ...(key !== undefined ? { key } : {}),
        delivery: "once",
        attempts: job.attempt,
        failures: [],
        createdAt: at,
        availableAt: at,
        status: "inflight",
      });
      // Cut at shutdown: left unacknowledged, so the lease lapses and it runs again.
      if (abort.aborted) return;
      await wire.settle(job.signal, job.id);
    } catch (err) {
      if (abort.aborted) return;
      if (job.attempt <= decl.retries) {
        await wire.release(job.signal, job.id, job.attempt);
        return;
      }
      const failure: SignalFailureReason = {
        code: "handler_error",
        message: err instanceof Error ? err.message : String(err),
        at: now(),
        attempt: job.attempt,
      };
      await wire.settle(
        job.signal,
        job.id,
        decl.deadLetter
          ? {
              id: job.id,
              signal: job.signal,
              payload: JSON.stringify(payload ?? null),
              ...(key !== undefined ? { orderingKey: key } : {}),
              attempts: String(job.attempt),
              failures: JSON.stringify([failure]),
              createdAt: String(now()),
            }
          : undefined,
      );
    }
  }

  const streamPool = createOncePool<OnceConsumer, OnceJob>({
    concurrency: resolveSignalConcurrency(options.concurrency),
    leaseMs,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
    // Redis has no wake-up, and a run lasts as long as its handlers do.
    idlePollMs: options.pollMs ?? 1_000,
    consumers: () =>
      [...onceHandlers].flatMap(([name, handlers]) =>
        handlers.map((handler) => ({ signal: name, handler })),
      ),
    async claim({ signal }) {
      const entry = await wire.claim(signal, consumerName, now(), leaseMs);
      return entry === undefined ? undefined : { ...entry, signal };
    },
    run: deliverOnce,
    renew: (job) => wire.renew(job.signal, consumerName, job.id, job.attempt, now() + leaseMs),
    // What the handlers emitted through the outbox (broadcast, live).
    async others() {
      await outbox.drain();
      return false;
    },
    describe: (job) =>
      describeSignalJob(job.signal, job.id, job.fields.orderingKey ?? null, job.attempt),
  });

  async function drainOnceStreams(): Promise<void> {
    const names = [...options.signals].filter(([, decl]) => decl.delivery === "once");
    for (const [name] of names) {
      await wire.xgroupCreate(streamKey(name), STREAM_GROUP, "0", { mkstream: true });
    }
    await streamPool.drain();
    for (const [name] of names) await reapIdleConsumers(streamKey(name), consumerName);
  }

  /** Stream fields of a `once` message. */
  function streamFields(signal: string, payload: unknown, key: string | null | undefined) {
    return {
      payload: JSON.stringify(payload ?? null),
      signal,
      ...(key ? { orderingKey: key } : {}),
    };
  }

  /**
   * Send a keyed message once for its key.
   *
   * @returns Whether the local outbox takes it: it was sent now, or by an
   *   earlier emit of this bus whose answer never came
   */
  async function sendKeyed(message: Readonly<MutMessage>): Promise<boolean> {
    const { id, signal, delivery } = message;
    const base = { id, signal, owner: sender, ttlMs: idempotencyTtlMs, now: now() };
    // Held until an answer: the publish can be heard before the reply, or without one.
    const unsure = unanswered.has(id);
    unanswered.set(id, message);
    let result: KeyedSendResult;
    if (delivery === "once") {
      await wire.xgroupCreate(streamKey(signal), STREAM_GROUP, "0", { mkstream: true });
      result = await wire.emitOnce({
        ...base,
        fields: streamFields(signal, message.payload, message.key),
      });
    } else {
      // The message keeps its id on the wire, so this bus knows it when it hears it back.
      result = await wire.emitOnce({
        ...base,
        channel: delivery === "broadcast" ? bcastChannel(signal) : liveChannel(signal),
        body: pubBody(id, origin, message.payload),
      });
    }
    unanswered.delete(id);
    if (result === "sent" && delivery === "once") streamPool.wake();
    return result === "sent" || (result === "mine" && unsure);
  }

  async function relayToRedis(signal: string, payload: unknown, key?: string): Promise<void> {
    const decl = options.signals.get(signal);
    if (!decl) return;
    if (decl.delivery === "once") {
      const stream = streamKey(signal);
      await wire.xgroupCreate(stream, STREAM_GROUP, "0", { mkstream: true });
      await wire.xadd(stream, "*", streamFields(signal, payload, key));
      streamPool.wake();
      return;
    }
    const body = pubBody(crypto.randomUUID(), origin, payload);
    if (decl.delivery === "broadcast") {
      await wire.publish(bcastChannel(signal), body);
    } else {
      await wire.publish(liveChannel(signal), body);
    }
  }

  return {
    driverId: "redis",
    async emit(signal, payload, emitOptions) {
      await outbox.emit(signal, payload, emitOptions);
      // A keyed message was sent by the commit, through `sendKeyed`.
      if (emitOptions?.idempotencyKey !== undefined) return;
      await relayToRedis(signal, payload, emitOptions?.key);
    },
    async begin() {
      const staged: Array<{ signal: string; payload: unknown; key?: string }> = [];
      const tx = await outbox.begin();
      return {
        write: (k, v) => tx.write(k, v),
        async emit(signal, payload, emitOptions) {
          await tx.emit(signal, payload, emitOptions);
          if (emitOptions?.idempotencyKey !== undefined) return;
          staged.push({ signal, payload, key: emitOptions?.key });
        },
        async commit() {
          await tx.commit();
          for (const e of staged) await relayToRedis(e.signal, e.payload, e.key);
        },
        rollback: () => tx.rollback(),
      };
    },
    async subscribe(signal, subscriberId, handler) {
      if (compete && options.signals.get(signal)?.delivery === "once") {
        const list = onceHandlers.get(signal) ?? [];
        list.push(handler);
        onceHandlers.set(signal, list);
        return () => {
          const next = (onceHandlers.get(signal) ?? []).filter((item) => item !== handler);
          onceHandlers.set(signal, next);
        };
      }
      if (options.signals.get(signal)?.delivery === "broadcast") {
        const list = remoteHandlers.get(signal) ?? [];
        list.push(handler);
        remoteHandlers.set(signal, list);
        const unsub = await outbox.subscribe(signal, subscriberId, handler);
        return () => {
          const next = (remoteHandlers.get(signal) ?? []).filter((item) => item !== handler);
          if (next.length === 0) remoteHandlers.delete(signal);
          else remoteHandlers.set(signal, next);
          return unsub();
        };
      }
      return outbox.subscribe(signal, subscriberId, handler);
    },
    live(signal, opts) {
      return createLiveIterable(async (emit) => {
        if (opts?.afterId !== undefined && opts.afterId.length > 0) {
          await outbox.checkLiveResume(signal, opts.afterId);
        }
        const set = liveSet(signal);
        set.add(emit);
        const iterator = outbox.live(signal, opts)[Symbol.asyncIterator]();
        let stopped = false;
        const pump = async (): Promise<void> => {
          try {
            for (;;) {
              if (stopped) break;
              const next = await iterator.next();
              if (stopped || next.done) break;
              emit(next.value);
            }
          } catch {
            /* Iterator closed. */
          }
        };
        void pump();
        return () => {
          stopped = true;
          set.delete(emit);
          if (set.size === 0) liveEmitters.delete(signal);
          void iterator.return?.();
        };
      });
    },
    checkLiveResume: (signal, afterId) => outbox.checkLiveResume(signal, afterId),
    async quiesce() {
      // Together, so the two share one deadline.
      await Promise.all([streamPool.quiesce(), outbox.quiesce!()]);
    },
    async drain() {
      if (compete) await drainOnceStreams();
      await outbox.drain();
    },
    async deadLetters(signalName) {
      const rest = await outbox.deadLetters(signalName);
      const fromStream = await readDeadLetters(signalName);
      return [...rest, ...fromStream];
    },
    inspect: (signalName) => outbox.inspect(signalName),
    replay: (opts) => outbox.replay(opts),
    discard: (opts) => outbox.discard(opts),
    getWrite: (k) => outbox.getWrite(k),
    async close() {
      streamPool.close();
      for (const unsub of channelUnsubs) await unsub();
      if (ownsClient) await wire.close();
      await outbox.close();
    },
  };
}

/** Protocol-named redis signal driver. */
export const redisSignalDriver: SignalDriver = {
  id: "redis",
  open: openRedisSignal,
};
