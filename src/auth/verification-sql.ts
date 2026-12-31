/**
 * {@link VerificationStore} on `oke.oke_verifications`. Every use of a code is
 * one statement, so two instances cannot both use it or lose a wrong guess.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { ask, AUTH_PURGE_BATCH, numberOrNull, purgeEvery } from "./sql-rows.ts";
import { AUTH_TABLES } from "./tables.ts";
import type { OtpChannel, VerificationRow, VerificationStore } from "./verification.ts";

const COLUMNS =
  "id, identifier, value, expires_at, created_at, consumed_at, attempts, sealed_otp, last_delivered_at, last_channel, email, phone, session_id";

/**
 * Challenges on a SQL connection. The table is made by the migration role.
 *
 * @param sql - Connection
 * @param table - Physical table
 */
export function createSqlVerificationStore(
  sql: SqlConnection,
  table: string = engineRef(AUTH_TABLES.verifications),
): VerificationStore {
  const purge = purgeEvery(async (before) => {
    const rows = await ask(
      sql,
      `DELETE FROM ${table} WHERE id IN (
         SELECT id FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT ${AUTH_PURGE_BATCH}
       ) RETURNING id`,
      [before],
    );
    return rows.length;
  });
  const active = "consumed_at IS NULL AND expires_at > ?";
  const insert = `INSERT INTO ${table} AS held (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const values = (row: VerificationRow): unknown[] => [
    row.id,
    row.identifier,
    row.value,
    row.expiresAt,
    row.createdAt,
    row.consumedAt,
    row.attempts,
    row.sealedOtp ?? null,
    row.lastDeliveredAt ?? null,
    row.lastChannel ?? null,
    row.email ?? null,
    row.phone ?? null,
    row.sessionId ?? null,
  ];
  const replaced = COLUMNS.split(", ")
    .slice(1)
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");

  return {
    async add(row) {
      await purge(row.createdAt, row.createdAt);
      await ask(sql, insert, values(row));
    },

    async renew(row) {
      await purge(row.createdAt, row.createdAt);
      await ask(
        sql,
        `${insert} ON CONFLICT (id) DO UPDATE SET ${replaced}
         WHERE held.consumed_at IS NOT NULL OR held.expires_at <= ?`,
        [...values(row), row.createdAt],
      );
    },

    async find(id, now) {
      const [raw] = await ask(sql, `SELECT ${COLUMNS} FROM ${table} WHERE id = ? AND ${active}`, [
        id,
        now,
      ]);
      return raw === undefined ? undefined : fromSql(raw);
    },

    async findActive(identifier, now) {
      const [raw] = await ask(
        sql,
        `WITH wiped AS (
           UPDATE ${table} SET sealed_otp = NULL
           WHERE identifier = ? AND expires_at <= ? AND sealed_otp IS NOT NULL
         )
         SELECT ${COLUMNS} FROM ${table}
         WHERE identifier = ? AND ${active} ORDER BY created_at DESC, id DESC LIMIT 1`,
        [identifier, now, identifier, now],
      );
      return raw === undefined ? undefined : fromSql(raw);
    },

    async invalidate(identifier, now) {
      await ask(
        sql,
        `UPDATE ${table} SET consumed_at = ?, sealed_otp = NULL
         WHERE identifier = ? AND consumed_at IS NULL`,
        [now, identifier],
      );
    },

    async take(match, now) {
      const where = ["value = ?", active];
      const params: unknown[] = [match.value, now];
      if (match.identifier !== undefined) {
        where.push("identifier = ?");
        params.push(match.identifier);
      }
      if (match.identifierPrefix !== undefined) {
        where.push("starts_with(identifier, ?)");
        params.push(match.identifierPrefix);
      }
      if (match.sessionId !== undefined) {
        where.push("session_id = ?");
        params.push(match.sessionId);
      }
      // `consumed_at IS NULL` again on the update: a concurrent caller matches nothing.
      const [raw] = await ask(
        sql,
        `UPDATE ${table} SET consumed_at = ?, sealed_otp = NULL
         WHERE id = (SELECT id FROM ${table} WHERE ${where.join(" AND ")} LIMIT 1)
           AND consumed_at IS NULL
         RETURNING ${COLUMNS}`,
        [now, ...params],
      );
      return raw === undefined ? undefined : fromSql(raw);
    },

    async redeem(id, value, maxAttempts, now) {
      const [raw] = await ask(
        sql,
        `UPDATE ${table} SET
           attempts = attempts + CASE WHEN value = ? THEN 0 ELSE 1 END,
           consumed_at = CASE WHEN value = ? OR attempts + 1 >= ? THEN ?::bigint END,
           sealed_otp = CASE WHEN value = ? OR attempts + 1 >= ? THEN NULL ELSE sealed_otp END
         WHERE id = ? AND ${active} AND attempts < ?
         RETURNING (value = ?) AS matched`,
        [value, value, maxAttempts, now, value, maxAttempts, id, now, maxAttempts, value],
      );
      return raw?.["matched"] === true;
    },

    async attempt(id, maxAttempts, now) {
      const [raw] = await ask(
        sql,
        `UPDATE ${table} SET attempts = attempts + 1
         WHERE id = ? AND ${active} AND attempts < ? RETURNING attempts`,
        [id, now, maxAttempts],
      );
      return raw === undefined ? undefined : Number(raw["attempts"]);
    },

    async consume(id, now) {
      const rows = await ask(
        sql,
        `UPDATE ${table} SET consumed_at = ?, sealed_otp = NULL
         WHERE id = ? AND ${active} RETURNING id`,
        [now, id, now],
      );
      return rows.length > 0;
    },

    async recordDelivery(id, delivery) {
      await ask(
        sql,
        `UPDATE ${table} SET last_delivered_at = ?, last_channel = ?,
           email = COALESCE(?, email), phone = COALESCE(?, phone)
         WHERE id = ?`,
        [
          delivery.lastDeliveredAt,
          delivery.lastChannel,
          delivery.email ?? null,
          delivery.phone ?? null,
          id,
        ],
      );
    },
  };
}

function fromSql(raw: Record<string, unknown>): VerificationRow {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const delivered = numberOrNull(raw["last_delivered_at"]);
  const channel = text(raw["last_channel"]);
  return {
    id: String(raw["id"]),
    identifier: String(raw["identifier"]),
    value: String(raw["value"]),
    expiresAt: numberOrNull(raw["expires_at"]) ?? 0,
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
    consumedAt: numberOrNull(raw["consumed_at"]),
    attempts: numberOrNull(raw["attempts"]) ?? 0,
    sealedOtp: text(raw["sealed_otp"]),
    ...(delivered !== null ? { lastDeliveredAt: delivered } : {}),
    ...(channel !== null ? { lastChannel: channel as OtpChannel } : {}),
    email: text(raw["email"]),
    phone: text(raw["phone"]),
    sessionId: text(raw["session_id"]),
  };
}
