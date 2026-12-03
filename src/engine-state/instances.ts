/**
 * Fleet census on the OKModel client — `oke_instances`, one row per process.
 *
 * Own-row upsert, no sweeper. Alive means `lease_expires_at > now`; readers
 * filter expired rows. Same rows as the `postgres` driver in
 * `drivers/instances-postgres.ts`.
 */
import { gt } from "okmodel/pg";

import type { ConfigEnv } from "../config/index.ts";
import type { InstanceRow, InstanceStore } from "../kernel/instances.ts";
import { ALL_ROWS, mapped, type EngineDb } from "./db.ts";

interface StoredInstance {
  readonly id: string;
  readonly startedAt: number;
  readonly heartbeatAt: number;
  readonly leaseExpiresAt: number;
  readonly env: string;
  readonly pid: number | null;
}

function toRow(row: StoredInstance): InstanceRow {
  return {
    id: row.id,
    startedAt: row.startedAt,
    heartbeatAt: row.heartbeatAt,
    leaseExpiresAt: row.leaseExpiresAt,
    env: row.env as ConfigEnv,
    ...(row.pid !== null ? { pid: row.pid } : {}),
  };
}

/**
 * Instance store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelInstanceStore(db: EngineDb): InstanceStore {
  const table = db.oke_instances;
  return {
    kind: "postgres",
    async upsert(row) {
      await mapped(() =>
        table.insert(
          {
            id: row.id,
            startedAt: row.startedAt,
            heartbeatAt: row.heartbeatAt,
            leaseExpiresAt: row.leaseExpiresAt,
            env: row.env,
            pid: row.pid ?? null,
          },
          { onConflict: { on: "id", update: ["heartbeatAt", "leaseExpiresAt", "env", "pid"] } },
        ),
      );
    },
    async get(id) {
      const row = await mapped(() => table.one({ where: { id } }));
      return row === null ? undefined : toRow(row);
    },
    async list() {
      const rows = await mapped(() => table.find({ limit: ALL_ROWS }));
      return rows.map(toRow);
    },
    async listAlive(now) {
      const rows = await mapped(() =>
        table.find({ where: { leaseExpiresAt: gt(now) }, limit: ALL_ROWS }),
      );
      return rows.map(toRow);
    },
    async remove(id) {
      await mapped(() => table.delete({ where: { id } }));
    },
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
  };
}
