/**
 * Channel consent, bounce, and receipt rows on the OKModel client —
 * `oke_channel_consent`, `oke_channel_bounce`, `oke_channel_receipt`.
 * The cache and write queue are `elements/channel/ledger-core.ts`, shared with
 * the SQL ledger.
 *
 * Receipt writes stamp `updated_at` with the database clock and the reload
 * cursor reads it, so the cursor does not depend on instance clocks. OKModel's
 * typed writes take no database-side expression, so those statements are the
 * one place this file uses `raw`.
 */
import { fragment, gte, like, or, raw, trusted } from "okmodel/pg";

import {
  createChannelLedger,
  type ChannelLedgerBackend,
  type PostgresChannelLedger,
} from "../elements/channel/ledger-core.ts";
import type { OptOut } from "../elements/channel/consent.ts";
import { ALL_ROWS, mapped, type EngineDb } from "./db.ts";

/** Result row of a raw receipt write (`RETURNING id`). */
class WrittenReceipt {
  id = "";
}

/** Result row of the database-clock read. */
class DatabaseClock {
  db_now = 0;
}

/**
 * Escape `\`, `%`, and `_` so a LIKE pattern matches the text literally.
 *
 * @param text - Literal text
 */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&");
}

/**
 * Open the ledger over the engine client and load the current rows.
 *
 * @param db - The engine tables on the app's OKModel client
 */
export function openModelChannelLedger(db: EngineDb): Promise<PostgresChannelLedger> {
  const receipts = db.oke_channel_receipt;
  const clock = trusted(receipts, "engine state: database clock for the receipt reload cursor");
  const optOutTable = (name: "consent" | "bounce") =>
    (name === "consent"
      ? db.oke_channel_consent
      : db.oke_channel_bounce) as typeof db.oke_channel_consent;

  const backend: ChannelLedgerBackend = {
    async upsertOptOut(table, subject, medium, at) {
      await mapped(() =>
        optOutTable(table).insert(
          { subject, medium, at },
          { onConflict: { on: ["subject", "medium"], update: ["at"] } },
        ),
      );
    },
    async deleteOptOut(table, subject, medium) {
      await mapped(() => optOutTable(table).delete({ where: { subject, medium } }));
    },
    async loadOptOuts(table) {
      const rows = await mapped(() => optOutTable(table).find({ limit: ALL_ROWS }));
      return rows.map((row): OptOut => ({
        subject: row.subject,
        medium: row.medium as OptOut["medium"],
        at: row.at,
      }));
    },
    async insertReceipt(receipt) {
      await mapped(() =>
        raw(
          clock,
          WrittenReceipt,
          "write",
          fragment`INSERT INTO oke.oke_channel_receipt (id, body, message_id, updated_at) VALUES (${receipt.id}, ${JSON.stringify(receipt)}, ${receipt.messageId ?? null}, (extract(epoch from clock_timestamp())*1000)::bigint) RETURNING id`,
        ),
      );
    },
    async writeStatus(next) {
      await mapped(() =>
        raw(
          clock,
          WrittenReceipt,
          "write",
          fragment`UPDATE oke.oke_channel_receipt SET body = ${JSON.stringify(next)}, message_id = ${next.messageId ?? null}, updated_at = (extract(epoch from clock_timestamp())*1000)::bigint WHERE id = ${next.id} RETURNING id`,
        ),
      );
    },
    async findReceiptBody(messageId) {
      const needle = `"messageId":${JSON.stringify(messageId)}`;
      const rows = await mapped(() =>
        receipts.find({
          where: or([{ id: messageId }, { messageId }, { body: like(`%${likeLiteral(needle)}%`) }]),
          limit: 1,
        }),
      );
      return rows[0]?.body;
    },
    async receiptsWithoutMessageId() {
      const rows = await mapped(() =>
        receipts.find({ where: { messageId: null }, limit: ALL_ROWS }),
      );
      return rows.map((row) => ({ id: row.id, body: row.body }));
    },
    async setMessageId(id, messageId) {
      await mapped(() => receipts.update({ where: { id, messageId: null }, set: { messageId } }));
    },
    async receiptDelta(since) {
      // The clock is read first. A row that commits between the two reads has
      // `updated_at` at or after this value and shows up on the next pass too.
      const [now] = await mapped(() =>
        raw(
          clock,
          DatabaseClock,
          "read",
          fragment`SELECT (extract(epoch from clock_timestamp())*1000)::bigint AS db_now`,
        ),
      );
      const rows = await mapped(() =>
        receipts.find({ where: { updatedAt: gte(since) }, limit: ALL_ROWS }),
      );
      return {
        dbNow: now === undefined ? undefined : Number(now.db_now),
        bodies: rows.map((row) => row.body),
      };
    },
  };
  return createChannelLedger(backend);
}
