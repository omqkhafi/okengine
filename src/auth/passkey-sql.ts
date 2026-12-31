/**
 * {@link PasskeyStore} on `oke.oke_passkeys`.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import type { PasskeyStore } from "./passkey-store.ts";
import { ask, numberOrNull } from "./sql-rows.ts";
import { AUTH_TABLES } from "./tables.ts";

const COLUMNS = "credential_id, user_id, public_key, counter, created_at";

/**
 * Passkeys on a SQL connection. The table is made by the migration role.
 *
 * @param sql - Connection
 * @param table - Physical table
 */
export function createSqlPasskeyStore(
  sql: SqlConnection,
  table: string = engineRef(AUTH_TABLES.passkeys),
): PasskeyStore {
  return {
    async find(credentialId) {
      const [raw] = await ask(sql, `SELECT ${COLUMNS} FROM ${table} WHERE credential_id = ?`, [
        credentialId,
      ]);
      if (raw === undefined) return undefined;
      return {
        credentialId: String(raw["credential_id"]),
        userId: String(raw["user_id"]),
        publicKey: String(raw["public_key"]),
        counter: numberOrNull(raw["counter"]) ?? 0,
        createdAt: numberOrNull(raw["created_at"]) ?? 0,
      };
    },

    async add(credential) {
      const rows = await ask(
        sql,
        `INSERT INTO ${table} (${COLUMNS}) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (credential_id) DO NOTHING RETURNING credential_id`,
        [
          credential.credentialId,
          credential.userId,
          credential.publicKey,
          credential.counter,
          credential.createdAt,
        ],
      );
      return rows.length > 0;
    },

    async advance(credentialId, counter) {
      const rows = await ask(
        sql,
        `UPDATE ${table} SET counter = ?
         WHERE credential_id = ? AND (counter < ? OR (counter = 0 AND ?::bigint = 0))
         RETURNING credential_id`,
        [counter, credentialId, counter, counter],
      );
      return rows.length > 0;
    },

    async remove(credentialId) {
      await ask(sql, `DELETE FROM ${table} WHERE credential_id = ?`, [credentialId]);
    },

    async removeUser(userId) {
      await ask(sql, `DELETE FROM ${table} WHERE user_id = ?`, [userId]);
    },
  };
}
