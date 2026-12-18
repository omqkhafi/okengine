/**
 * `postgres` signal driver — transactional emit (dual-write fix).
 *
 * `fx.emit` inserts into the outbox on the caller's connection. `once`
 * consumers claim with `FOR UPDATE SKIP LOCKED`. Broadcast and live stay
 * unread in the table; each instance polls `db_at` from an in-memory cursor.
 * Wakeups use `LISTEN` / `NOTIFY` when the client has them; otherwise the
 * boot scheduler polls `drain`.
 */

import type { SignalDelivery } from "../manifest/types.ts";
import { lockRelation, PG_DDL_LOCK } from "./pg-ddl.ts";
import {
  createTableSignalBus,
  POSTGRES_SIGNAL_DEFAULT_LAG_MS,
  SIGNAL_CHANNEL,
  type NewSignalMessage,
  type SignalRow,
  type SignalTable,
  type TableSignalBus,
} from "./signal-table-bus.ts";
import type { SignalBus, SignalDriver, SignalOpenOptions } from "./signal-types.ts";

export { POSTGRES_SIGNAL_DEFAULT_LAG_MS };

/** Row shape in `oke_signal_messages`. */
interface MsgRow {
  id: string;
  signal: string;
  payload: string;
  ordering_key: string | null;
  delivery: SignalDelivery;
  attempts: number;
  failures: string;
  created_at: number;
  available_at: number;
  status: "pending" | "inflight" | "delivered" | "dead";
  locked_by: string | null;
  lease_expires_at: number | null;
  delivered_to: string;
  parent_run_id: string | null;
  origin: string | null;
  /** Database clock at insert (`clock_timestamp`), not the application clock. */
  db_at: number | null;
}

/** Minimal SQL + listen surface for the postgres signal driver. */
export interface PostgresSignalSql {
  query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  exec(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
  /**
   * Run `fn` inside a transaction. Nested calls join the outer txn.
   *
   * @param fn - Body
   */
  begin<T>(fn: (sql: PostgresSignalSql) => Promise<T>): Promise<T>;
  /**
   * LISTEN channel; returns unsubscribe.
   * Optional — Bun.SQL has no listen API. Omit it and poll {@link SignalBus.drain}.
   *
   * @param channel - Channel name
   * @param onNotify - Payload callback
   */
  listen?(channel: string, onNotify: (payload: string) => void): Promise<() => void>;
  /**
   * NOTIFY channel. Optional when the client cannot notify.
   *
   * @param channel - Channel name
   * @param payload - Payload
   */
  notify?(channel: string, payload: string): Promise<void>;
  close(): Promise<void>;
}

/** Claim next once-row: pending/unlocked or lease-expired, blocked by same-key inflight. */
const CLAIM_ONCE_SQL = `SELECT * FROM oke_signal_messages WHERE signal=? AND delivery='once' AND available_at<=? AND ((status='pending' AND locked_by IS NULL) OR (status='inflight' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?)) AND (ordering_key IS NULL OR NOT EXISTS (SELECT 1 FROM oke_signal_messages h WHERE h.signal=oke_signal_messages.signal AND h.ordering_key=oke_signal_messages.ordering_key AND h.id<>oke_signal_messages.id AND h.status='inflight' AND h.lease_expires_at IS NOT NULL AND h.lease_expires_at>?)) ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED`;

/** `clock_timestamp()` in milliseconds. Stamped in SQL, not from the app clock. */
const DB_CLOCK_MS_SQL = `(extract(epoch from clock_timestamp())*1000)::bigint`;

/**
 * Broadcast/live statements the in-memory fake routes to one dedicated branch.
 * Inserts stamp `db_at` from `clock_timestamp()`.
 */
export const POSTGRES_SIGNAL_FANOUT_SQL = {
  /** Insert including `db_at` from the database clock. */
  insert: `INSERT INTO oke_signal_messages (id, signal, payload, ordering_key, delivery, attempts, failures, created_at, available_at, status, locked_by, lease_expires_at, delivered_to, parent_run_id, origin, db_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${DB_CLOCK_MS_SQL})`,
  /** Poll `db_at >=` and read the database clock from the same statement. */
  poll: `SELECT m.id, m.signal, m.payload, m.ordering_key, m.delivery, m.attempts, m.failures, m.created_at, m.available_at, m.status, m.locked_by, m.lease_expires_at, m.delivered_to, m.parent_run_id, m.origin, m.db_at, ${DB_CLOCK_MS_SQL} AS db_now FROM (SELECT ${DB_CLOCK_MS_SQL} AS db_now) AS clock LEFT JOIN oke_signal_messages m ON m.delivery IN ('broadcast', 'live') AND m.db_at >= ?`,
  /** Backfill `db_at` from `created_at` (not 0). */
  backfill: `UPDATE oke_signal_messages SET db_at = created_at WHERE db_at IS NULL`,
  /** Supports the fan-out poll. */
  index: `CREATE INDEX IF NOT EXISTS oke_signal_messages_delivery_db_at ON oke_signal_messages (signal, delivery, db_at)`,
} as const;

/** Drop broadcast rows only after the overlap window has closed. */
const BROADCAST_TTL_DELETE_SQL = `DELETE FROM oke_signal_messages WHERE delivery = 'broadcast' AND db_at < ?`;

function isOnceClaim(text: string): boolean {
  return (
    /FOR\s+UPDATE\s+SKIP\s+LOCKED/i.test(text) &&
    /oke_signal_messages/i.test(text) &&
    /delivery\s*=\s*'once'/i.test(text)
  );
}

function isFanoutPoll(text: string): boolean {
  return /^SELECT\b/i.test(text) && /db_at\s*>=/i.test(text) && /clock_timestamp\s*\(/i.test(text);
}

function isSelectStatus(text: string): boolean {
  return /^SELECT\s+\*\s+FROM\s+oke_signal_messages\s+WHERE\s+signal\s*=\s*\?\s+AND\s+status\s*=\s*\?\s*$/i.test(
    text,
  );
}

function isSelectPending(text: string): boolean {
  return /^SELECT\s+\*\s+FROM\s+oke_signal_messages\s+WHERE\s+status\s+IN\s*\('pending',\s*'inflight'\)\s*$/i.test(
    text,
  );
}

function isSelectSignal(text: string): boolean {
  return /^SELECT\s+\*\s+FROM\s+oke_signal_messages\s+WHERE\s+signal\s*=\s*\?\s*$/i.test(text);
}

function isSelectWrite(text: string): boolean {
  return /^SELECT\s+value\s+FROM\s+oke_signal_writes\s+WHERE\s+key\s*=\s*\?\s*$/i.test(text);
}

function isSelectId(text: string): boolean {
  return /^SELECT\s+\*\s+FROM\s+oke_signal_messages\s+WHERE\s+id\s*=\s*\?\s*$/i.test(text);
}

function isSelectLive(text: string): boolean {
  return /^SELECT\s+\*\s+FROM\s+oke_signal_messages\s+WHERE\s+signal\s*=\s*\?\s+AND\s+delivery\s*=\s*'live'\s+ORDER\s+BY\s+created_at\s+ASC\s*$/i.test(
    text,
  );
}

function isCreateTable(text: string): boolean {
  return /^CREATE\s+TABLE/i.test(text);
}

function isDeliveryDbAtIndex(text: string): boolean {
  return /^CREATE\s+INDEX\b/i.test(text) && /oke_signal_messages_delivery_db_at/i.test(text);
}

function isCreateIndex(text: string): boolean {
  return /^CREATE\s+INDEX/i.test(text) && !isDeliveryDbAtIndex(text);
}

function isBroadcastTtlDelete(text: string): boolean {
  return /^DELETE\s+FROM\s+oke_signal_messages\s+WHERE\s+delivery\s*=\s*'broadcast'\s+AND\s+db_at\s*<\s*\?\s*$/i.test(
    text,
  );
}

function isDeleteLive(text: string): boolean {
  return /^DELETE\s+FROM\s+oke_signal_messages\s+WHERE\s+id\s*=\s*\?\s+AND\s+delivery\s*=\s*'live'\s*$/i.test(
    text,
  );
}

function isDeleteDead(text: string): boolean {
  return /^DELETE\s+FROM\s+oke_signal_messages\s+WHERE\s+id\s*=\s*\?\s+AND\s+signal\s*=\s*\?\s+AND\s+status\s*=\s*'dead'\s*$/i.test(
    text,
  );
}

function isInsertDbAt(text: string): boolean {
  return /^INSERT\s+INTO\s+oke_signal_messages\b/i.test(text) && /clock_timestamp\s*\(/i.test(text);
}

function isInsertMessage(text: string): boolean {
  return (
    /^INSERT\s+INTO\s+oke_signal_messages\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)\s*$/i.test(text) &&
    !isInsertDbAt(text)
  );
}

function isInsertWrite(text: string): boolean {
  return /^INSERT\s+INTO\s+oke_signal_writes\s*\(key,\s*value\)\s*VALUES\s*\(\?,\s*\?\)\s*$/i.test(
    text,
  );
}

function isBackfillDbAt(text: string): boolean {
  return /^UPDATE\s+oke_signal_messages\s+SET\s+db_at\s*=\s*created_at\s+WHERE\s+db_at\s+IS\s+NULL\s*$/i.test(
    text,
  );
}

function isUpdateById(text: string): boolean {
  return (
    /^UPDATE\s+oke_signal_messages\s+SET\s+(.+)\s+WHERE\s+id\s*=\s*\?\s*$/i.test(text) &&
    !isBackfillDbAt(text)
  );
}

function isAlterAddColumn(text: string): boolean {
  return /^ALTER\s+TABLE\s+oke_signal_messages\s+ADD\s+COLUMN/i.test(text);
}

const POSTGRES_SIGNAL_FAKE_BRANCHES: ReadonlyArray<{
  readonly name: string;
  readonly test: (text: string) => boolean;
}> = [
  { name: "once-claim", test: isOnceClaim },
  { name: "fanout-poll", test: isFanoutPoll },
  { name: "select-status", test: isSelectStatus },
  { name: "select-pending", test: isSelectPending },
  { name: "select-signal", test: isSelectSignal },
  { name: "select-write", test: isSelectWrite },
  { name: "select-id", test: isSelectId },
  { name: "select-live", test: isSelectLive },
  { name: "create-table", test: isCreateTable },
  { name: "index-delivery-db-at", test: isDeliveryDbAtIndex },
  { name: "create-index", test: isCreateIndex },
  { name: "delete-broadcast-ttl", test: isBroadcastTtlDelete },
  { name: "delete-live", test: isDeleteLive },
  { name: "delete-dead", test: isDeleteDead },
  { name: "insert-db-at", test: isInsertDbAt },
  { name: "insert-message", test: isInsertMessage },
  { name: "insert-write", test: isInsertWrite },
  { name: "backfill-db-at", test: isBackfillDbAt },
  { name: "update-by-id", test: isUpdateById },
  { name: "alter-add-column", test: isAlterAddColumn },
];

/**
 * In-memory fake branches whose predicates match `sql`.
 *
 * Broadcast/live statements must match exactly one branch so a broader
 * regex cannot swallow them.
 *
 * @param sql - Statement text
 */
export function postgresSignalFakeBranches(sql: string): readonly string[] {
  const text = sql.trim();
  const names: string[] = [];
  for (const branch of POSTGRES_SIGNAL_FAKE_BRANCHES) {
    if (branch.test(text)) names.push(branch.name);
  }
  return names;
}

function fieldText(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return fallback;
}

function msgRowFromFields(row: Record<string, unknown>): MsgRow {
  const orderingKey = row.ordering_key;
  const parentRunId = row.parent_run_id;
  return {
    id: fieldText(row.id, ""),
    signal: fieldText(row.signal, ""),
    payload: fieldText(row.payload, "null"),
    ordering_key:
      orderingKey === undefined || orderingKey === null ? null : fieldText(orderingKey, ""),
    delivery: row.delivery as SignalDelivery,
    attempts: Number(row.attempts ?? 0),
    failures: fieldText(row.failures, "[]"),
    created_at: Number(row.created_at),
    available_at: Number(row.available_at),
    status: (row.status as MsgRow["status"]) ?? "pending",
    locked_by: (row.locked_by as string | null) ?? null,
    lease_expires_at:
      row.lease_expires_at === undefined || row.lease_expires_at === null
        ? null
        : Number(row.lease_expires_at),
    delivered_to: fieldText(row.delivered_to, "[]"),
    parent_run_id:
      parentRunId === undefined || parentRunId === null ? null : fieldText(parentRunId, ""),
    origin: row.origin === undefined || row.origin === null ? null : fieldText(row.origin, ""),
    db_at: row.db_at === undefined || row.db_at === null ? null : Number(row.db_at),
  };
}

/**
 * In-memory Postgres-protocol fake with transactions, SKIP LOCKED, LISTEN/NOTIFY.
 */
export function createPostgresSignalFake(options?: {
  readonly now?: () => number;
  readonly durablePath?: string;
}): PostgresSignalSql & {
  /** Force-kill mid-transaction (drops uncommitted state). */
  killActiveTransaction(): void;
} {
  const clock = options?.now ?? (() => Date.now());
  const listeners = new Map<string, Set<(payload: string) => void>>();

  type State = {
    messages: MsgRow[];
    writes: Map<string, unknown>;
  };

  let committed: State = { messages: [], writes: new Map() };
  let active: { state: State; done: boolean } | null = null;

  async function hydrate(): Promise<void> {
    if (!options?.durablePath) return;
    const file = Bun.file(options.durablePath);
    if (!(await file.exists())) return;
    const text = await file.text();
    if (!text.trim()) return;
    const snap = JSON.parse(text) as {
      messages: MsgRow[];
      writes: Array<[string, unknown]>;
    };
    committed = {
      messages: snap.messages.map((m) => ({
        ...m,
        ordering_key: m.ordering_key ?? null,
        lease_expires_at: m.lease_expires_at ?? null,
        parent_run_id: m.parent_run_id ?? null,
        origin: m.origin ?? null,
        db_at: m.db_at ?? null,
      })),
      writes: new Map(snap.writes),
    };
  }

  async function persist(): Promise<void> {
    if (!options?.durablePath) return;
    const { mkdir } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await mkdir(dirname(options.durablePath), { recursive: true });
    await Bun.write(
      options.durablePath,
      JSON.stringify({
        messages: committed.messages,
        writes: [...committed.writes.entries()],
      }),
    );
  }

  // Eager load if durable — open() will await ensureReady.
  let ready: Promise<void> | null = null;
  function ensureReady(): Promise<void> {
    if (!ready) ready = hydrate();
    return ready;
  }

  function view(): State {
    return active?.state ?? committed;
  }

  function cloneState(s: State): State {
    return {
      messages: s.messages.map((m) => ({ ...m })),
      writes: new Map(s.writes),
    };
  }

  const api: PostgresSignalSql & {
    killActiveTransaction(): void;
    _ensureReady: () => Promise<void>;
  } = {
    _ensureReady: ensureReady,
    killActiveTransaction() {
      active = null;
    },
    async query(sql, params = []) {
      await ensureReady();
      const text = sql.trim();
      const state = view();

      // Claim: SELECT … FOR UPDATE SKIP LOCKED (pending or lease-expired inflight),
      // with per-key serialization when ordering_key is set.
      if (isOnceClaim(text)) {
        const signal = String(params[0]);
        const t = Number(params[1]);
        const leaseCutoff = Number(params[2]);
        const keyLeaseCutoff = params.length >= 4 ? Number(params[3]) : t;
        const row = state.messages.find((m) => {
          if (m.signal !== signal || m.delivery !== "once" || m.available_at > t) return false;
          const pendingOk = m.status === "pending" && m.locked_by === null;
          const leaseExpired =
            m.status === "inflight" &&
            m.lease_expires_at !== null &&
            m.lease_expires_at <= leaseCutoff;
          if (!pendingOk && !leaseExpired) return false;
          if (m.ordering_key != null && m.ordering_key !== "") {
            const blocked = state.messages.some(
              (other) =>
                other.id !== m.id &&
                other.signal === m.signal &&
                other.ordering_key === m.ordering_key &&
                other.status === "inflight" &&
                other.lease_expires_at !== null &&
                other.lease_expires_at > keyLeaseCutoff,
            );
            if (blocked) return false;
          }
          return true;
        });
        if (!row) return [];
        // Hold the row before yielding so a concurrent claim skips it.
        row.status = "inflight";
        if (row.locked_by === null) row.locked_by = "claimed";
        return [{ ...row }];
      }

      // Before broader SELECTs: poll reads db_at and the database clock together.
      if (isFanoutPoll(text)) {
        const lower = Number(params[0]);
        const dbNow = clock();
        const matched = state.messages.filter(
          (m) =>
            (m.delivery === "broadcast" || m.delivery === "live") &&
            m.db_at != null &&
            m.db_at >= lower,
        );
        if (matched.length === 0) return [{ db_now: dbNow }];
        return matched.map((m) => ({ ...m, db_now: dbNow }));
      }

      if (isSelectStatus(text)) {
        return state.messages
          .filter((m) => m.signal === params[0] && m.status === params[1])
          .map((m) => ({ ...m }));
      }

      if (isSelectPending(text)) {
        return state.messages
          .filter((m) => m.status === "pending" || m.status === "inflight")
          .map((m) => ({ ...m }));
      }

      if (isSelectSignal(text)) {
        return state.messages.filter((m) => m.signal === params[0]).map((m) => ({ ...m }));
      }

      if (isSelectWrite(text)) {
        const v = state.writes.get(String(params[0]));
        if (v === undefined) return [];
        return [{ value: JSON.stringify(v) }];
      }

      if (isSelectId(text)) {
        return state.messages.filter((m) => m.id === params[0]).map((m) => ({ ...m }));
      }

      if (isSelectLive(text)) {
        return state.messages
          .filter((m) => m.signal === params[0] && m.delivery === "live")
          .map((m) => ({ ...m }));
      }

      throw new Error(`postgres signal fake: unsupported query: ${sql}`);
    },
    async exec(sql, params = []) {
      await ensureReady();
      const text = sql.trim();
      const state = view();

      if (/pg_advisory_xact_lock/i.test(text)) return { changes: 0 };
      if (isCreateTable(text)) return { changes: 0 };
      // Dedicated index branch before the broader CREATE INDEX match.
      if (isDeliveryDbAtIndex(text)) return { changes: 0 };
      if (isCreateIndex(text)) return { changes: 0 };

      if (isBroadcastTtlDelete(text)) {
        const cutoff = Number(params[0]);
        let changes = 0;
        for (let i = state.messages.length - 1; i >= 0; i--) {
          const m = state.messages[i]!;
          if (m.delivery === "broadcast" && m.db_at != null && m.db_at < cutoff) {
            state.messages.splice(i, 1);
            changes += 1;
          }
        }
        return { changes };
      }

      if (isDeleteLive(text)) {
        let changes = 0;
        for (let i = state.messages.length - 1; i >= 0; i--) {
          const m = state.messages[i]!;
          if (m.id === params[0] && m.delivery === "live") {
            state.messages.splice(i, 1);
            changes += 1;
          }
        }
        return { changes };
      }

      if (isDeleteDead(text)) {
        let changes = 0;
        for (let i = state.messages.length - 1; i >= 0; i--) {
          const m = state.messages[i]!;
          if (m.id === params[0] && m.signal === params[1] && m.status === "dead") {
            state.messages.splice(i, 1);
            changes += 1;
          }
        }
        return { changes };
      }

      // Before the generic INSERT: `db_at` is `clock_timestamp()`, not a placeholder.
      if (isInsertDbAt(text)) {
        const head =
          /^INSERT\s+INTO\s+oke_signal_messages\s*\(([^)]+)\)\s*VALUES\s*\((.*)\)\s*$/i.exec(text);
        if (!head) throw new Error(`postgres signal fake: unsupported exec: ${sql}`);
        const cols = head[1]!.split(",").map((c) => c.trim());
        const fields: Record<string, unknown> = {};
        let pi = 0;
        for (const col of cols) {
          if (col === "db_at") {
            fields.db_at = clock();
            continue;
          }
          fields[col] = params[pi++];
        }
        state.messages.push(msgRowFromFields(fields));
        return { changes: 1 };
      }

      const insertMsg = isInsertMessage(text)
        ? /^INSERT\s+INTO\s+oke_signal_messages\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)\s*$/i.exec(
            text,
          )
        : null;
      if (insertMsg) {
        const cols = insertMsg[1]!.split(",").map((c) => c.trim());
        const row: Record<string, unknown> = {};
        cols.forEach((c, i) => {
          row[c] = params[i];
        });
        state.messages.push(msgRowFromFields(row));
        return { changes: 1 };
      }

      if (isInsertWrite(text)) {
        state.writes.set(String(params[0]), JSON.parse(String(params[1])));
        return { changes: 1 };
      }

      // Before the generic UPDATE: backfill `db_at` from `created_at`.
      if (isBackfillDbAt(text)) {
        let changes = 0;
        for (const m of state.messages) {
          if (m.db_at == null) {
            m.db_at = m.created_at;
            changes += 1;
          }
        }
        return { changes };
      }

      const upd = isUpdateById(text)
        ? /^UPDATE\s+oke_signal_messages\s+SET\s+(.+)\s+WHERE\s+id\s*=\s*\?\s*$/i.exec(text)
        : null;
      if (upd) {
        const id = String(params[params.length - 1]);
        const row = state.messages.find((m) => m.id === id);
        if (!row) return { changes: 0 };
        const sets = upd[1]!.split(",").map((s) => s.trim());
        let pi = 0;
        const mut = row as unknown as Record<string, unknown>;
        for (const set of sets) {
          const [col, rhs] = set.split("=").map((x) => x.trim());
          if (rhs === "?") {
            mut[col!] = params[pi++];
          } else if (rhs === "NULL") {
            mut[col!] = null;
          } else if (
            (rhs?.startsWith("'") && rhs.endsWith("'")) ||
            (rhs?.startsWith('"') && rhs.endsWith('"'))
          ) {
            mut[col!] = rhs.slice(1, -1);
          }
        }
        return { changes: 1 };
      }

      if (isAlterAddColumn(text)) {
        return { changes: 0 };
      }

      throw new Error(`postgres signal fake: unsupported exec: ${sql}`);
    },
    async begin(fn) {
      await ensureReady();
      if (active && !active.done) {
        // Join caller's transaction (dual-write enrolment).
        return fn(api);
      }
      active = { state: cloneState(committed), done: false };
      try {
        const result = await fn(api);
        if (active) {
          committed = active.state;
          active.done = true;
          active = null;
          await persist();
        }
        return result;
      } catch (err) {
        active = null;
        throw err;
      }
    },
    async listen(channel, onNotify) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(onNotify);
      return () => {
        set!.delete(onNotify);
      };
    },
    async notify(channel, payload) {
      const set = listeners.get(channel);
      if (!set) return;
      for (const fn of set) fn(payload);
    },
    async close() {
      listeners.clear();
      active = null;
    },
  };

  return api;
}

async function ensureSchema(sql: PostgresSignalSql): Promise<void> {
  await sql.begin(async (tx) => {
    await lockRelation(tx, PG_DDL_LOCK.signalMessages);
    await tx.exec(`CREATE TABLE IF NOT EXISTS oke_signal_messages (
    id TEXT PRIMARY KEY,
    signal TEXT,
    payload TEXT,
    ordering_key TEXT,
    delivery TEXT,
    attempts INTEGER,
    failures TEXT,
    created_at BIGINT,
    available_at BIGINT,
    status TEXT,
    locked_by TEXT,
    lease_expires_at BIGINT,
    delivered_to TEXT,
    parent_run_id TEXT,
    origin TEXT,
    db_at BIGINT
  )`);
    // Existing tables created before leases / keys: add columns in place.
    try {
      await tx.exec(
        `ALTER TABLE oke_signal_messages ADD COLUMN IF NOT EXISTS lease_expires_at BIGINT`,
      );
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    try {
      await tx.exec(`ALTER TABLE oke_signal_messages ADD COLUMN IF NOT EXISTS ordering_key TEXT`);
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    try {
      await tx.exec(`ALTER TABLE oke_signal_messages ADD COLUMN IF NOT EXISTS parent_run_id TEXT`);
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    try {
      await tx.exec(`ALTER TABLE oke_signal_messages ADD COLUMN IF NOT EXISTS origin TEXT`);
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    await lockRelation(tx, PG_DDL_LOCK.signalWrites);
    await tx.exec(`CREATE TABLE IF NOT EXISTS oke_signal_writes (
    key TEXT PRIMARY KEY,
    value TEXT
  )`);
    try {
      await lockRelation(tx, PG_DDL_LOCK.signalLiveCreated);
      await tx.exec(
        `CREATE INDEX IF NOT EXISTS oke_signal_messages_live_created ON oke_signal_messages (signal, delivery, created_at)`,
      );
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    try {
      await tx.exec(`ALTER TABLE oke_signal_messages ADD COLUMN IF NOT EXISTS db_at BIGINT`);
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
    try {
      await tx.exec(POSTGRES_SIGNAL_FANOUT_SQL.backfill);
    } catch {
      /* fake / older engines — ignore */
    }
    try {
      await lockRelation(tx, PG_DDL_LOCK.signalDeliveryDbAt);
      await tx.exec(POSTGRES_SIGNAL_FANOUT_SQL.index);
    } catch {
      /* fake / older engines without IF NOT EXISTS — ignore */
    }
  });
}

/**
 * Options for {@link openPostgresSignal}.
 */
export interface PostgresSignalOpenOptions extends SignalOpenOptions {
  /**
   * Overlap window (ms) for broadcast and live polls.
   * Rows with `db_at >= cursor - lagMs` are re-read and deduped by id.
   * Defaults to {@link POSTGRES_SIGNAL_DEFAULT_LAG_MS}.
   */
  readonly lagMs?: number;
}

const LIVE_HISTORY_SQL = `SELECT * FROM oke_signal_messages WHERE signal = ? AND delivery = 'live' ORDER BY created_at ASC`;

/** A snake-case result row as a {@link SignalRow}. */
function signalRowFromSql(row: Record<string, unknown>): SignalRow {
  const optText = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
  const optNum = (v: unknown): number | null =>
    v === undefined || v === null || v === "" ? null : Number(v);
  return {
    id: String(row.id),
    signal: String(row.signal),
    payload: String(row.payload),
    orderingKey: optText(row.ordering_key),
    delivery: row.delivery as SignalDelivery,
    attempts: Number(row.attempts),
    failures: String(row.failures ?? "[]"),
    createdAt: Number(row.created_at),
    availableAt: Number(row.available_at),
    status: row.status as SignalRow["status"],
    lockedBy: optText(row.locked_by),
    leaseExpiresAt: optNum(row.lease_expires_at),
    deliveredTo: String(row.delivered_to ?? "[]"),
    parentRunId: optText(row.parent_run_id),
    origin: optText(row.origin),
    dbAt: optNum(row.db_at),
  };
}

function insertParams(m: NewSignalMessage): unknown[] {
  return [
    m.id,
    m.signal,
    m.payload,
    m.orderingKey,
    m.delivery,
    0,
    "[]",
    m.createdAt,
    m.availableAt,
    "pending",
    null,
    null,
    "[]",
    m.parentRunId,
    m.origin,
  ];
}

/** The signal tables as seen through a {@link PostgresSignalSql}. */
function sqlSignalTable(sql: PostgresSignalSql): SignalTable<PostgresSignalSql> {
  const rows = async (text: string, params: readonly unknown[]) =>
    (await sql.query(text, params)).map(signalRowFromSql);
  return {
    async readFanout(lower) {
      const raw = await sql.query(POSTGRES_SIGNAL_FANOUT_SQL.poll, [lower]);
      let dbNow = Number.NaN;
      const out: SignalRow[] = [];
      for (const row of raw) {
        if (Number.isNaN(dbNow)) dbNow = Number(row.db_now);
        if (row.id == null) continue;
        out.push(signalRowFromSql(row));
      }
      if (!Number.isFinite(dbNow)) {
        throw new Error("postgres signal: fanout poll did not return db_now");
      }
      return { rows: out, dbNow };
    },
    claimOnce(signal, now, subscriberId, leaseMs) {
      return sql.begin(async (tx) => {
        const claimed = await tx.query(CLAIM_ONCE_SQL, [signal, now, now, now]);
        const hit = claimed[0];
        if (!hit) return undefined;
        const attempts = Number(hit.attempts) + 1;
        const leaseExpiresAt = now + leaseMs;
        await tx.exec(
          `UPDATE oke_signal_messages SET status = 'inflight', locked_by = ?, attempts = ?, lease_expires_at = ? WHERE id = ?`,
          [subscriberId, attempts, leaseExpiresAt, hit.id],
        );
        return signalRowFromSql({
          ...hit,
          locked_by: subscriberId,
          attempts,
          status: "inflight",
          lease_expires_at: leaseExpiresAt,
        });
      });
    },
    async commit(writes, messages) {
      await sql.begin(async (tx) => {
        for (const [k, v] of writes) {
          await tx.exec(`INSERT INTO oke_signal_writes (key, value) VALUES (?, ?)`, [k, v]);
        }
        for (const m of messages) {
          await tx.exec(POSTGRES_SIGNAL_FANOUT_SQL.insert, insertParams(m));
        }
      });
      if (typeof sql.notify === "function") {
        await sql.notify(SIGNAL_CHANNEL, "commit");
      }
    },
    async enqueue(tx, messages) {
      for (const m of messages) {
        await tx.exec(POSTGRES_SIGNAL_FANOUT_SQL.insert, insertParams(m));
      }
    },
    async settle(id, s) {
      const sets = ["status = ?", "locked_by = NULL", "lease_expires_at = NULL"];
      const params: unknown[] = [s.status];
      if (s.failures !== undefined) {
        sets.push("failures = ?");
        params.push(s.failures);
      }
      if (s.availableAt !== undefined) {
        sets.push("available_at = ?");
        params.push(s.availableAt);
      }
      await sql.exec(`UPDATE oke_signal_messages SET ${sets.join(", ")} WHERE id = ?`, [
        ...params,
        id,
      ]);
    },
    async setFailures(id, failures) {
      await sql.exec(`UPDATE oke_signal_messages SET failures = ? WHERE id = ?`, [failures, id]);
    },
    liveHistory: (signal) => rows(LIVE_HISTORY_SQL, [signal]),
    async deleteLive(id) {
      await sql.exec(`DELETE FROM oke_signal_messages WHERE id = ? AND delivery = 'live'`, [id]);
    },
    rowsOf: (signal) => rows(`SELECT * FROM oke_signal_messages WHERE signal = ?`, [signal]),
    deadRows: (signal) =>
      rows(`SELECT * FROM oke_signal_messages WHERE signal = ? AND status = ?`, [signal, "dead"]),
    async byId(id) {
      return (await rows(`SELECT * FROM oke_signal_messages WHERE id = ?`, [id]))[0];
    },
    async setPayload(id, payload) {
      await sql.exec(`UPDATE oke_signal_messages SET payload = ? WHERE id = ?`, [payload, id]);
    },
    async requeue(id, availableAt, deliveredTo) {
      await sql.exec(
        `UPDATE oke_signal_messages SET status = 'pending', locked_by = NULL, lease_expires_at = NULL, attempts = 0, available_at = ?, delivered_to = ? WHERE id = ?`,
        [availableAt, deliveredTo, id],
      );
    },
    async discardDead(id, signal) {
      const result = await sql.exec(
        `DELETE FROM oke_signal_messages WHERE id = ? AND signal = ? AND status = 'dead'`,
        [id, signal],
      );
      return result.changes;
    },
    async readWrite(key) {
      const found = await sql.query(`SELECT value FROM oke_signal_writes WHERE key = ?`, [key]);
      return found[0] ? String(found[0].value) : undefined;
    },
    async deleteBroadcastBefore(cutoff) {
      await sql.exec(BROADCAST_TTL_DELETE_SQL, [cutoff]);
    },
    ...(typeof sql.listen === "function"
      ? {
          listen: async (onWake: () => void) => {
            const stop = await sql.listen!(SIGNAL_CHANNEL, () => onWake());
            return () => {
              stop();
            };
          },
        }
      : {}),
    close: () => sql.close(),
  };
}

/**
 * Open a postgres-backed signal bus.
 *
 * @param options - Declarations / sql fake / clock / lag window
 */
export async function openPostgresSignal(options: PostgresSignalOpenOptions): Promise<
  SignalBus & {
    emitInTransaction: TableSignalBus<PostgresSignalSql>["emitInTransaction"];
    sql: PostgresSignalSql;
  }
> {
  const now = options.now ?? (() => Date.now());
  const sql =
    (options.sql as PostgresSignalSql | undefined) ??
    createPostgresSignalFake({
      now,
      durablePath: options.durablePath,
    });

  if ("_ensureReady" in sql && typeof sql._ensureReady === "function") {
    await (sql as { _ensureReady: () => Promise<void> })._ensureReady();
  }
  await ensureSchema(sql);

  const bus = await createTableSignalBus(sqlSignalTable(sql), {
    signals: options.signals,
    now,
    leaseMs: options.leaseMs,
    lagMs: options.lagMs,
    pollMs: options.pollMs,
  });
  return Object.assign(bus, { sql });
}

/** Protocol-named postgres signal driver. */
export const postgresSignalDriver: SignalDriver = {
  id: "postgres",
  open: openPostgresSignal,
};
