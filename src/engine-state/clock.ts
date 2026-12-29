/**
 * Clock schedules and their leader lease on the OKModel client — `oke_crons`.
 * Same rows and same lease rules as `createPostgresCronStore` in
 * `drivers/clock-postgres.ts`: the lease is claimed with
 * `find({ lock: Lock.update, wait: Wait.skip })`, so an instance racing another for
 * a due cron skips the row the other holds; an expired lease is reclaimed
 * lazily on the next claim (no sweeper).
 */
import { fragment } from "okmodel/pg";
import { Lock } from "okmodel/pg/lock";

import { cronFromStored, cronToStored } from "../drivers/clock-rows.ts";
import type { CronStore } from "../elements/clock/reconcile.ts";
import { ALL_ROWS, mapped, rawWrite, type EngineDb } from "./db.ts";

/** The `oke_crons` columns an upsert rewrites. */
const UPSERT_COLUMNS = [
  "declaredCron",
  "declaredEvery",
  "overrideCron",
  "overrideEvery",
  "effectiveCron",
  "effectiveEvery",
  "timezone",
  "overridable",
  "status",
  "lockedBy",
  "leaseExpiresAt",
  "lastRunAt",
  "nextRunAt",
  "dstAmbiguity",
] as const;

/**
 * Cron store over the engine client.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function createModelCronStore(db: EngineDb): CronStore & { close(): Promise<void> } {
  return {
    kind: "postgres",
    async get(name) {
      const row = await mapped(() => db.oke_crons.one({ where: { name } }));
      return row === null ? undefined : cronFromStored(row);
    },
    async put(row) {
      await mapped(() =>
        db.oke_crons.insert(cronToStored(row), {
          onConflict: { on: "name", update: UPSERT_COLUMNS },
        }),
      );
    },
    async list() {
      const rows = await mapped(() => db.oke_crons.find({ limit: ALL_ROWS }));
      return rows.map(cronFromStored);
    },
    async acquireLease(name, instanceId, now, leaseMs) {
      // One statement: the row is taken only if no other claimer holds its lock
      // (`SKIP LOCKED`) and it is free, ours, or lapsed.
      const won = await rawWrite(
        db.oke_crons,
        fragment`UPDATE oke.oke_crons SET locked_by = ${instanceId}, lease_expires_at = ${now + leaseMs}::bigint WHERE name = (SELECT name FROM oke.oke_crons WHERE name = ${name} AND (locked_by IS NULL OR locked_by = ${instanceId} OR lease_expires_at <= ${now}::bigint) FOR UPDATE SKIP LOCKED) RETURNING 1 AS n`,
      );
      return won > 0;
    },
    async update(name, fn) {
      await mapped(() =>
        db.tx(async (tx) => {
          const [prev] = await tx.oke_crons.find({ where: { name }, limit: 1, lock: Lock.update });
          await tx.oke_crons.insert(cronToStored(fn(prev ? cronFromStored(prev) : undefined)), {
            onConflict: { on: "name", update: UPSERT_COLUMNS },
          });
        }),
      );
    },
    async close() {
      /* The OKModel client belongs to the store runtime. */
    },
  };
}
