/**
 * Wide events of the `postgres` runs driver on the OKModel client —
 * `oke_runs (id, payload)`, the payload a JSONB object.
 *
 * OKModel has no typed door for a SQL string, so `query` runs the Console's
 * `FROM runs` dialect over the stored events with the in-memory driver's
 * DuckDB session, the same dialect the `files` and `memory` drivers answer.
 */
import { gte, inList, lt } from "okmodel/pg";

import { openMemoryRunsSession, type MemoryRunsSession } from "../runs/drivers/memory.ts";
import { retentionKeepMs } from "../runs/retention.ts";
import type { RunsQueryOptions, RunsRow, RunsStore, WideEvent } from "../runs/types.ts";
import { ALL_ROWS, jsonbCell, mapped, type EngineDb } from "./db.ts";

/** Idle time after which the query session (a DuckDB instance and its copy of the events) is closed. */
export const RUNS_SESSION_IDLE_MS = 30_000;

/** Payloads fetched per statement when catching up with new events. */
const CATCH_UP_CHUNK = 500;

/** Rows one `prune` call deletes at most. */
export const RUNS_PRUNE_BATCH = 5000;

/** Wait before the next prune once one found less than a batch. */
export const RUNS_PRUNE_INTERVAL_MS = 60_000;

/**
 * JSONB holds neither U+0000 nor a lone surrogate (22P05). A run event is telemetry, often
 * carrying request text, so those become U+FFFD instead of losing the event.
 */
const storable = (_key: string, value: unknown): unknown =>
  typeof value === "string" ? value.toWellFormed().replaceAll("\0", "\uFFFD") : value;

/**
 * Runs store over the engine client.
 *
 * `query` keeps a session between calls — the events it has loaded and the
 * `runs` table built from them — and per call reads the ids, fetches only the
 * payloads it has not seen, and appends them. Rows another process wrote are
 * seen the same way. An event it holds that left the table (or the retention
 * window) is removed from the session, so what a query sees is always the
 * window's rows.
 *
 * With `keep`, `query` and `all` read only rows whose `at` is inside the window,
 * and `prune` deletes the older ones, {@link RUNS_PRUNE_BATCH} per call, each
 * call its own short statements.
 *
 * @param db - The engine tables on the app's OKModel client
 * @param options - Retention window (`"forever"` when unset) and clock
 */
export function createModelRunsStore(
  db: EngineDb,
  options: { readonly keep?: string; readonly now?: () => number } = {},
): RunsStore {
  const table = db.oke_runs;
  const keepMs = retentionKeepMs(options.keep);
  const now = options.now ?? Date.now;
  /** Oldest `at` still retained; unset keeps everything. */
  const cutoff = (): string | undefined =>
    keepMs === null ? undefined : new Date(now() - keepMs).toISOString();
  /** The `where` of a read: the retained window. */
  const retained = () => {
    const from = cutoff();
    return from === undefined ? {} : { at: gte(from) };
  };
  const all = async (): Promise<WideEvent[]> => {
    const rows = await mapped(() =>
      table.find({ where: retained(), select: ["payload"], limit: ALL_ROWS }),
    );
    return rows.map((row) => row.payload as WideEvent);
  };

  let pruneDue = 0;
  const prune = async (): Promise<number> => {
    const before = cutoff();
    if (before === undefined || now() < pruneDue) return 0;
    // Set first: a failing statement is retried after the interval, not on the next tick.
    pruneDue = now() + RUNS_PRUNE_INTERVAL_MS;
    const oldest = await mapped(() =>
      table.find({
        select: ["id"],
        where: { at: lt(before) },
        orderBy: { at: "asc" },
        limit: RUNS_PRUNE_BATCH,
      }),
    );
    if (oldest.length === 0) return 0;
    const result = await mapped(() =>
      table.delete({ where: { id: inList(oldest.map((row) => row.id)) } }),
    );
    // A full batch means more may be waiting: go again on the next tick.
    if (oldest.length === RUNS_PRUNE_BATCH) pruneDue = 0;
    return result.count;
  };

  let session: MemoryRunsSession | undefined;
  let seen = new Set<string>();
  let idle: ReturnType<typeof setTimeout> | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const drop = async (): Promise<void> => {
    clearTimeout(idle);
    const old = session;
    session = undefined;
    seen = new Set();
    await old?.close();
  };

  /** Bring the session level with the table. */
  const catchUp = async (): Promise<RunsStore> => {
    const ids = (
      await mapped(() => table.find({ where: retained(), select: ["id"], limit: ALL_ROWS }))
    ).map((row) => row.id);
    if (session !== undefined && seen.size > 0) {
      const present = new Set(ids);
      const gone = new Set<string>();
      for (const id of seen) if (!present.has(id)) gone.add(id);
      if (gone.size > 0) {
        await session.remove(gone);
        for (const id of gone) seen.delete(id);
      }
    }
    session ??= openMemoryRunsSession();
    const fresh = ids.filter((id) => !seen.has(id));
    for (let from = 0; from < fresh.length; from += CATCH_UP_CHUNK) {
      const chunk = fresh.slice(from, from + CATCH_UP_CHUNK);
      const rows = await mapped(() =>
        table.find({ where: { id: inList(chunk) }, limit: chunk.length }),
      );
      for (const row of rows) {
        await session.append(row.payload as WideEvent);
        seen.add(row.id);
      }
    }
    return session;
  };

  return {
    driverId: "postgres",
    async append(event) {
      await mapped(() => table.insert({ id: event.id, payload: jsonbCell(event, storable) }));
    },
    async flush() {
      /* row-level writes are immediate */
    },
    query(sql: string, options?: RunsQueryOptions): Promise<RunsRow[]> {
      const run = tail.then(async () => {
        clearTimeout(idle);
        try {
          const live = await catchUp();
          return await live.query(sql, options);
        } finally {
          // Idle counts from the end of a query: a slow one must not use up the next one's window.
          idle = setTimeout(() => {
            tail = tail.then(drop, drop);
          }, RUNS_SESSION_IDLE_MS);
          idle.unref?.();
        }
      });
      tail = run.catch(() => undefined);
      return run;
    },
    all,
    prune,
    async close() {
      // The OKModel client belongs to the store runtime; the query session is this store's.
      await tail.catch(() => undefined);
      await drop();
    },
  };
}
