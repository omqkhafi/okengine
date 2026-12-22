/**
 * Wide events of the `postgres` runs driver on the OKModel client —
 * `oke_runs (id, payload)`, the payload a JSONB object.
 *
 * OKModel has no typed door for a SQL string, so `query` runs the Console's
 * `FROM runs` dialect over the stored events with the in-memory driver's
 * DuckDB session, the same dialect the `files` and `memory` drivers answer.
 */
import { inList } from "okmodel/pg";

import { memoryRunsDriver } from "../runs/drivers/memory.ts";
import type { RunsQueryOptions, RunsRow, RunsStore, WideEvent } from "../runs/types.ts";
import { ALL_ROWS, jsonbCell, mapped, type EngineDb } from "./db.ts";

/** Idle time after which the query session (a DuckDB instance and its copy of the events) is closed. */
export const RUNS_SESSION_IDLE_MS = 30_000;

/** Payloads fetched per statement when catching up with new events. */
const CATCH_UP_CHUNK = 500;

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
 * seen the same way. If an event it holds is gone from the table, the session
 * is dropped and rebuilt, so what a query sees is always the table's rows.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelRunsStore(db: EngineDb): RunsStore {
  const table = db.oke_runs;
  const all = async (): Promise<WideEvent[]> => {
    const rows = await mapped(() => table.find({ limit: ALL_ROWS }));
    return rows.map((row) => row.payload as WideEvent);
  };

  let session: RunsStore | undefined;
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
    const ids = (await mapped(() => table.find({ select: ["id"], limit: ALL_ROWS }))).map(
      (row) => row.id,
    );
    if (seen.size > 0) {
      const present = new Set(ids);
      for (const id of seen) {
        if (!present.has(id)) {
          await drop();
          break;
        }
      }
    }
    session ??= await memoryRunsDriver.open();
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
        const live = await catchUp();
        clearTimeout(idle);
        idle = setTimeout(() => {
          tail = tail.then(drop, drop);
        }, RUNS_SESSION_IDLE_MS);
        idle.unref?.();
        return live.query(sql, options);
      });
      tail = run.catch(() => undefined);
      return run;
    },
    all,
    async close() {
      // The OKModel client belongs to the store runtime; the query session is this store's.
      await tail.catch(() => undefined);
      await drop();
    },
  };
}
