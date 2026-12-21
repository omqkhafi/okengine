/**
 * How a cron schedule is stored in `oke_crons`, shared by the SQL driver and
 * the OKModel store so both read and write the same rows.
 */
import type { CronRow, CronStatus } from "../elements/clock/reconcile.ts";

/** One `oke_crons` row, with the field names of the declared table. */
export interface StoredCron {
  readonly name: string;
  readonly declaredCron: string | null;
  readonly declaredEvery: string | null;
  readonly overrideCron: string | null;
  readonly overrideEvery: string | null;
  readonly effectiveCron: string | null;
  readonly effectiveEvery: string | null;
  readonly timezone: string;
  readonly overridable: boolean;
  readonly status: string;
  readonly lockedBy: string | null;
  readonly leaseExpiresAt: number | null;
  readonly lastRunAt: number | null;
  readonly nextRunAt: number | null;
  /** JSON text of {@link CronRow.dstAmbiguity}. */
  readonly dstAmbiguity: string | null;
}

function strOrUndef(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return String(v);
}

function numOrUndef(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * A snake-case SQL result row as a {@link StoredCron}.
 *
 * @param row - Result row of `oke_crons`
 */
export function storedCronFromSql(row: Record<string, unknown>): StoredCron {
  const text = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
  const num = (v: unknown): number | null => numOrUndef(v) ?? null;
  return {
    name: String(row.name),
    declaredCron: text(row.declared_cron),
    declaredEvery: text(row.declared_every),
    overrideCron: text(row.override_cron),
    overrideEvery: text(row.override_every),
    effectiveCron: text(row.effective_cron),
    effectiveEvery: text(row.effective_every),
    timezone: String(row.timezone ?? "UTC"),
    overridable: Boolean(row.overridable),
    status: String(row.status),
    lockedBy: text(row.locked_by),
    leaseExpiresAt: num(row.lease_expires_at),
    lastRunAt: num(row.last_run_at),
    nextRunAt: num(row.next_run_at),
    dstAmbiguity: text(row.dst_ambiguity),
  };
}

/**
 * The schedule a stored row describes.
 *
 * @param row - Stored row
 */
export function cronFromStored(row: StoredCron): CronRow {
  let dstAmbiguity: CronRow["dstAmbiguity"];
  if (typeof row.dstAmbiguity === "string" && row.dstAmbiguity.trim()) {
    dstAmbiguity = JSON.parse(row.dstAmbiguity) as CronRow["dstAmbiguity"];
  }
  return {
    name: row.name,
    declaredCron: strOrUndef(row.declaredCron),
    declaredEvery: strOrUndef(row.declaredEvery),
    overrideCron: strOrUndef(row.overrideCron),
    overrideEvery: strOrUndef(row.overrideEvery),
    effectiveCron: strOrUndef(row.effectiveCron),
    effectiveEvery: strOrUndef(row.effectiveEvery),
    timezone: String(row.timezone ?? "UTC"),
    overridable: Boolean(row.overridable),
    status: String(row.status) as CronStatus,
    leaderInstanceId: strOrUndef(row.lockedBy),
    leaderLeaseUntil: numOrUndef(row.leaseExpiresAt),
    lastRunAt: numOrUndef(row.lastRunAt),
    nextRunAt: numOrUndef(row.nextRunAt),
    dstAmbiguity,
  };
}

/**
 * The stored row of a schedule.
 *
 * @param row - Schedule
 */
export function cronToStored(row: CronRow): StoredCron {
  return {
    name: row.name,
    declaredCron: row.declaredCron ?? null,
    declaredEvery: row.declaredEvery ?? null,
    overrideCron: row.overrideCron ?? null,
    overrideEvery: row.overrideEvery ?? null,
    effectiveCron: row.effectiveCron ?? null,
    effectiveEvery: row.effectiveEvery ?? null,
    timezone: row.timezone,
    overridable: row.overridable,
    status: row.status,
    lockedBy: row.leaderInstanceId ?? null,
    leaseExpiresAt: row.leaderLeaseUntil ?? null,
    lastRunAt: row.lastRunAt ?? null,
    nextRunAt: row.nextRunAt ?? null,
    dstAmbiguity: row.dstAmbiguity ? JSON.stringify(row.dstAmbiguity) : null,
  };
}
