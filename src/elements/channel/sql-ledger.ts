/**
 * Postgres-backed consent, suppression, and receipt ledger on the SQL driver.
 *
 * Creates the ledger tables at open and talks plain SQL. The cache, write
 * queue, and receipt merge are `ledger-core.ts`; an app that carries the engine
 * tables in an OKModel store gets the same ledger over that client instead
 * (`engine-state/channel-ledger.ts`).
 */

import { execIfNotExists } from "../../drivers/pg-ddl.ts";
import type { OptOut } from "./consent.ts";
import {
  createChannelLedger,
  type ChannelLedgerBackend,
  type ChannelReceiptLookup,
  type OptOutTable,
  type PostgresChannelLedger,
} from "./ledger-core.ts";
import type { DeliveryReceipt } from "./receipts.ts";

export type { ChannelReceiptLookup, PostgresChannelLedger };

/** SQL surface the channel ledger needs (`?` placeholders). */
export interface ChannelLedgerSql {
  /**
   * Run a query and return rows.
   *
   * @param sql - Statement
   * @param params - Bindings
   */
  query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
  /**
   * Run a statement.
   *
   * @param sql - Statement
   * @param params - Bindings
   */
  exec(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
}

const CONSENT = "oke_channel_consent";
const BOUNCE = "oke_channel_bounce";
const RECEIPT = "oke_channel_receipt";
/** Postgres `clock_timestamp()` in milliseconds. Writes use the database clock. */
const DB_NOW_MS = "(extract(epoch from clock_timestamp())*1000)::bigint";

function readMillis(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * The ledger rows as plain SQL.
 *
 * @param sql - App SQL client
 */
function sqlBackend(sql: ChannelLedgerSql): ChannelLedgerBackend {
  const optOutTable = (table: OptOutTable): string => (table === "consent" ? CONSENT : BOUNCE);
  return {
    async upsertOptOut(table, subject, medium, at) {
      await sql.exec(
        `INSERT INTO ${optOutTable(table)} (subject, medium, at) VALUES (?, ?, ?) ON CONFLICT (subject, medium) DO UPDATE SET at = excluded.at`,
        [subject, medium, at],
      );
    },
    async deleteOptOut(table, subject, medium) {
      await sql.exec(`DELETE FROM ${optOutTable(table)} WHERE subject = ? AND medium = ?`, [
        subject,
        medium,
      ]);
    },
    async loadOptOuts(table) {
      const rows = await sql.query(`SELECT subject, medium, at FROM ${optOutTable(table)}`);
      return rows.map((row): OptOut => ({
        subject: String(row.subject),
        medium: String(row.medium) as OptOut["medium"],
        at: Number(row.at),
      }));
    },
    async insertReceipt(receipt: DeliveryReceipt) {
      await sql.exec(
        `INSERT INTO ${RECEIPT} (id, body, message_id, updated_at) VALUES (?, ?, ?, ${DB_NOW_MS})`,
        [receipt.id, JSON.stringify(receipt), receipt.messageId ?? null],
      );
    },
    async writeStatus(next: DeliveryReceipt) {
      await sql.exec(
        `UPDATE ${RECEIPT} SET body = ?, message_id = ?, updated_at = ${DB_NOW_MS} WHERE id = ?`,
        [JSON.stringify(next), next.messageId ?? null, next.id],
      );
    },
    async findReceiptBody(messageId) {
      const needle = `"messageId":${JSON.stringify(messageId)}`;
      const rows = await sql.query(
        `SELECT id, body, message_id, updated_at FROM ${RECEIPT} WHERE id = ? OR message_id = ? OR position(? in body) > 0 LIMIT 1`,
        [messageId, messageId, needle],
      );
      return rows[0]?.body;
    },
    async receiptsWithoutMessageId() {
      const rows = await sql.query(`SELECT id, body FROM ${RECEIPT} WHERE message_id IS NULL`);
      return rows.map((row) => ({ id: String(row.id), body: row.body }));
    },
    async setMessageId(id, messageId) {
      await sql.exec(`UPDATE ${RECEIPT} SET message_id = ? WHERE id = ? AND message_id IS NULL`, [
        messageId,
        id,
      ]);
    },
    async receiptDelta(since) {
      const rows = await sql.query(
        `SELECT r.id, r.body, r.message_id, r.updated_at, now_ms.db_now FROM (SELECT ${DB_NOW_MS} AS db_now) AS now_ms LEFT JOIN ${RECEIPT} r ON r.updated_at >= ?`,
        [since],
      );
      let dbNow: number | undefined;
      const bodies: unknown[] = [];
      for (const row of rows) {
        const read = readMillis(row.db_now);
        if (read !== undefined) dbNow = read;
        if (row.id == null || row.body == null) continue;
        bodies.push(row.body);
      }
      return { dbNow, bodies };
    },
  };
}

/**
 * Open the ledger tables and load the current rows.
 *
 * @param sql - App SQL client
 */
export async function openPostgresChannelLedger(
  sql: ChannelLedgerSql,
): Promise<PostgresChannelLedger> {
  await execIfNotExists(
    sql,
    `CREATE TABLE IF NOT EXISTS ${CONSENT} (subject TEXT NOT NULL, medium TEXT NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (subject, medium))`,
  );
  await execIfNotExists(
    sql,
    `CREATE TABLE IF NOT EXISTS ${BOUNCE} (subject TEXT NOT NULL, medium TEXT NOT NULL, at BIGINT NOT NULL, PRIMARY KEY (subject, medium))`,
  );
  await execIfNotExists(
    sql,
    `CREATE TABLE IF NOT EXISTS ${RECEIPT} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`,
  );
  await sql.exec(
    `ALTER TABLE ${RECEIPT} ADD COLUMN IF NOT EXISTS updated_at BIGINT NOT NULL DEFAULT 0`,
  );
  await sql.exec(`ALTER TABLE ${RECEIPT} ADD COLUMN IF NOT EXISTS message_id TEXT`);
  await execIfNotExists(
    sql,
    `CREATE INDEX IF NOT EXISTS oke_channel_receipt_message_id_idx ON ${RECEIPT} (message_id)`,
  );
  await execIfNotExists(
    sql,
    `CREATE INDEX IF NOT EXISTS oke_channel_receipt_updated_at_idx ON ${RECEIPT} (updated_at)`,
  );
  return createChannelLedger(sqlBackend(sql));
}
