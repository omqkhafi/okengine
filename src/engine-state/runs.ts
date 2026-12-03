/**
 * Wide events of the `postgres` runs driver on the OKModel client —
 * `oke_runs (id, payload)`. Same rows as `runs/drivers/postgres.ts`.
 *
 * OKModel has no typed door for a SQL string, so `query` runs the Console's
 * `FROM runs` dialect over the stored events with the in-memory driver's
 * DuckDB session, the same dialect the `files` and `memory` drivers answer.
 */
import { memoryRunsDriver } from "../runs/drivers/memory.ts";
import type { RunsQueryOptions, RunsRow, RunsStore, WideEvent } from "../runs/types.ts";
import { ALL_ROWS, mapped, type EngineDb } from "./db.ts";

/**
 * Runs store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelRunsStore(db: EngineDb): RunsStore {
  const table = db.oke_runs;
  const all = async (): Promise<WideEvent[]> => {
    const rows = await mapped(() => table.find({ limit: ALL_ROWS }));
    // Postgres keeps the 0.24 driver's `$2::jsonb` of JSON text as a JSONB string.
    return rows.map((row) => {
      const payload: unknown = row.payload;
      return (typeof payload === "string" ? JSON.parse(payload) : payload) as WideEvent;
    });
  };
  return {
    driverId: "postgres",
    async append(event) {
      await mapped(() => table.insert({ id: event.id, payload: JSON.stringify(event) as never }));
    },
    async flush() {
      /* row-level writes are immediate */
    },
    async query(sql: string, options?: RunsQueryOptions): Promise<RunsRow[]> {
      const events = await all();
      const session = await memoryRunsDriver.open();
      try {
        for (const event of events) await session.append(event);
        return await session.query(sql, options);
      } finally {
        await session.close();
      }
    },
    all,
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
  };
}
