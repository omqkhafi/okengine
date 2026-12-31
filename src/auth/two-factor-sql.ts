/**
 * {@link TwoFactorStore} on `oke.oke_two_factor`. Every use of a time step or a
 * recovery code is one statement, so two instances cannot both use it.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { ask, numberOrNull, stringList } from "./sql-rows.ts";
import { AUTH_TABLES } from "./tables.ts";
import type { TwoFactorMethod } from "./two-factor-challenge.ts";
import type { TwoFactorRow, TwoFactorStore } from "./two-factor-store.ts";

const COLUMNS =
  "user_id, method, secret, enabled, recovery_hashes, email, last_step, pending_method, pending_secret, pending_recovery_hashes, pending_email";

/**
 * Second factors on a SQL connection. The table is made by the migration role.
 *
 * @param sql - Connection
 * @param table - Physical table
 */
export function createSqlTwoFactorStore(
  sql: SqlConnection,
  table: string = engineRef(AUTH_TABLES.twoFactor),
): TwoFactorStore {
  return {
    async find(userId) {
      const [raw] = await ask(sql, `SELECT ${COLUMNS} FROM ${table} WHERE user_id = ?`, [userId]);
      return raw === undefined ? undefined : fromSql(raw);
    },

    async offer(userId, pending, now) {
      await ask(
        sql,
        `INSERT INTO ${table} (user_id, method, secret, enabled, recovery_hashes, pending_method,
           pending_secret, pending_recovery_hashes, pending_email, created_at, updated_at)
         VALUES (?, ?, '', 0, '[]', ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET
           pending_method = excluded.pending_method,
           pending_secret = excluded.pending_secret,
           pending_recovery_hashes = excluded.pending_recovery_hashes,
           pending_email = excluded.pending_email,
           updated_at = excluded.updated_at`,
        [
          userId,
          pending.method,
          pending.method,
          pending.secret,
          JSON.stringify(pending.recoveryHashes),
          pending.email ?? null,
          now,
          now,
        ],
      );
    },

    async confirm(userId, pending, step, now) {
      const rows = await ask(
        sql,
        `UPDATE ${table} SET
           method = pending_method, secret = pending_secret,
           recovery_hashes = pending_recovery_hashes, email = pending_email,
           enabled = 1, last_step = ?, updated_at = ?,
           pending_method = NULL, pending_secret = NULL,
           pending_recovery_hashes = NULL, pending_email = NULL
         WHERE user_id = ? AND pending_method = ? AND pending_secret = ?
           AND pending_email IS NOT DISTINCT FROM ?::text
         RETURNING user_id`,
        [step, now, userId, pending.method, pending.secret, pending.email ?? null],
      );
      return rows.length > 0;
    },

    async useStep(userId, step) {
      const rows = await ask(
        sql,
        `UPDATE ${table} SET last_step = ?
         WHERE user_id = ? AND enabled = 1 AND (last_step IS NULL OR last_step < ?)
         RETURNING user_id`,
        [step, userId, step],
      );
      return rows.length > 0;
    },

    async useRecovery(userId, hash) {
      // `jsonb_exists`, not the `?` operator: `?` is a placeholder here.
      const rows = await ask(
        sql,
        `UPDATE ${table} SET recovery_hashes = (recovery_hashes::jsonb - ?::text)::text
         WHERE user_id = ? AND enabled = 1 AND jsonb_exists(recovery_hashes::jsonb, ?::text)
         RETURNING user_id`,
        [hash, userId, hash],
      );
      return rows.length > 0;
    },

    async remove(userId) {
      await ask(sql, `DELETE FROM ${table} WHERE user_id = ?`, [userId]);
    },
  };
}

function fromSql(raw: Record<string, unknown>): TwoFactorRow {
  const text = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;
  const email = text(raw["email"]);
  const lastStep = numberOrNull(raw["last_step"]);
  const offered = text(raw["pending_method"]) as TwoFactorMethod | undefined;
  const offeredEmail = text(raw["pending_email"]);
  return {
    userId: String(raw["user_id"]),
    method: raw["method"] as TwoFactorMethod,
    secret: String(raw["secret"] ?? ""),
    enabled: Number(raw["enabled"]) === 1,
    recoveryHashes: stringList(raw["recovery_hashes"]),
    ...(email !== undefined ? { email } : {}),
    ...(lastStep !== null ? { lastStep } : {}),
    ...(offered !== undefined
      ? {
          pending: {
            method: offered,
            secret: String(raw["pending_secret"] ?? ""),
            recoveryHashes: stringList(raw["pending_recovery_hashes"]),
            ...(offeredEmail !== undefined ? { email: offeredEmail } : {}),
          },
        }
      : {}),
  };
}
