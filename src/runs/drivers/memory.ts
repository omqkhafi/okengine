/**
 * In-memory runs driver — default for `test` environments.
 *
 * Uses DuckDB so queries match the `files` driver dialect (`FROM runs`).
 */

import { duckQuery, duckQueryWithTimeout, openDuckDB, type DuckSession } from "../duckdb.ts";
import { createRunsTable, type RunsTable } from "../runs-table.ts";
import type {
  RunsDriver,
  RunsOpenOptions,
  RunsQueryOptions,
  RunsRow,
  RunsStore,
  WideEvent,
} from "../types.ts";

/**
 * Memory runs driver (DuckDB `:memory:`).
 */
export const memoryRunsDriver: RunsDriver = {
  id: "memory",
  async open(_options: RunsOpenOptions = {}): Promise<RunsStore> {
    return openMemoryRunsSession();
  },
};

/** The memory store, which can also drop events it holds. */
export interface MemoryRunsSession extends RunsStore {
  /**
   * Remove events by id, from the list and from the built `runs` table.
   *
   * @param ids - Event ids
   */
  remove(ids: ReadonlySet<string>): Promise<void>;
}

/** Open a {@link MemoryRunsSession}. */
export function openMemoryRunsSession(): MemoryRunsSession {
  let events: WideEvent[] = [];
  let session: DuckSession | undefined;
  let table: RunsTable | undefined;
  // One query at a time: the table is synced, and the sandbox flag toggled, on one connection.
  let tail: Promise<unknown> = Promise.resolve();

  async function runQuery(sql: string, options?: RunsQueryOptions): Promise<RunsRow[]> {
    session ??= await openDuckDB();
    const conn = session.conn;
    table ??= createRunsTable(conn);
    await table.sync(events);
    if (options?.sandbox === true) {
      await conn.run("SET enable_external_access = false");
    }
    try {
      const rows =
        options?.timeoutMs !== undefined
          ? await duckQueryWithTimeout(conn, sql, options.timeoutMs)
          : await duckQuery(conn, sql);
      if (options?.maxRows !== undefined && rows.length > options.maxRows) {
        return rows.slice(0, options.maxRows);
      }
      return rows;
    } finally {
      // A statement that is not a read may have changed the table: the next query rebuilds it.
      if (!READ_ONLY.test(sql)) table.invalidate();
      if (options?.sandbox === true) {
        try {
          await conn.run("SET enable_external_access = true");
        } catch {
          /* ignore */
        }
      }
    }
  }

  return {
    driverId: "memory",
    remove(ids: ReadonlySet<string>): Promise<void> {
      const run = tail.then(async () => {
        // Level the table first, so every removed event is one it holds.
        if (table !== undefined) await table.sync(events);
        const gone = events.filter((e) => ids.has(e.id)).map((e) => e.id);
        events = events.filter((e) => !ids.has(e.id));
        await table?.remove(gone);
      });
      tail = run.catch(() => undefined);
      return run;
    },
    async append(event: WideEvent): Promise<void> {
      events.push(event);
    },
    async flush(): Promise<void> {
      /* nothing buffered */
    },
    query(sql: string, options?: RunsQueryOptions): Promise<RunsRow[]> {
      const run = tail.then(() => runQuery(sql, options));
      tail = run.catch(() => undefined);
      return run;
    },
    async all(): Promise<WideEvent[]> {
      return [...events];
    },
    async close(): Promise<void> {
      events = [];
      table = undefined;
      session?.close();
      session = undefined;
    },
  };
}

/** Statements that read: after any other, the `runs` table is rebuilt before the next query. */
const READ_ONLY = /^\s*(?:\(\s*)*(?:select|with|from|describe|summarize|explain|show)\b/i;
