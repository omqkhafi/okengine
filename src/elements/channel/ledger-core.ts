/**
 * Consent, suppression, and receipt ledger over a durable backend.
 *
 * Reads are synchronous against a cache. Writes hit the backend and the cache.
 * Call {@link PostgresChannelLedger.reload} on another instance to see them.
 * Receipt reloads merge rows touched since the last read and keep the rest.
 *
 * The backend is the SQL driver (`sql-ledger.ts`) or the OKModel client
 * (`engine-state/channel-ledger.ts`); both keep the same rows.
 */

import type { ChannelMedium } from "../../manifest/types.ts";
import type { ConsentStore, OptOut } from "./consent.ts";
import type { DeliveryReceipt, ReceiptLedger } from "./receipts.ts";
import type { SuppressionEntry, SuppressionReason, SuppressionStore } from "./suppression.ts";

/**
 * Durable receipt read used when the in-memory cache misses.
 */
export interface ChannelReceiptLookup {
  /**
   * Load one receipt by receipt id or provider message id.
   *
   * @param messageId - Receipt id or provider message id
   */
  lookup(messageId: string): Promise<DeliveryReceipt | undefined>;
}

/** Shared channel ledger (consent + suppression + receipts). */
export interface PostgresChannelLedger {
  readonly consent: ConsentStore;
  readonly suppression: SuppressionStore;
  readonly receipts: ReceiptLedger & ChannelReceiptLookup;
  /** Wait for queued writes. */
  flush(): Promise<void>;
  /**
   * Wait for queued writes, then refresh the cache from the backend.
   * Receipts merge by id. Rows absent from the delta stay cached.
   */
  reload(): Promise<void>;
}

/** Which opt-out table a row belongs to. */
export type OptOutTable = "consent" | "bounce";

/** One stored receipt body, as the backend holds it (JSON text or a parsed object). */
export interface StoredReceiptBody {
  readonly id: string;
  readonly body: unknown;
}

/** What one receipt delta read returns. */
export interface ReceiptDelta {
  /** The database clock (epoch ms) read with the rows, when it could be read. */
  readonly dbNow: number | undefined;
  /** Receipt bodies whose `updated_at` is at or after the cursor. */
  readonly bodies: readonly unknown[];
}

/**
 * Durable rows of the ledger. Writes use the database clock for `updated_at`,
 * so the reload cursor does not depend on instance clocks.
 */
export interface ChannelLedgerBackend {
  upsertOptOut(
    table: OptOutTable,
    subject: string,
    medium: ChannelMedium | "all",
    at: number,
  ): Promise<void>;
  deleteOptOut(table: OptOutTable, subject: string, medium: ChannelMedium | "all"): Promise<void>;
  loadOptOuts(table: OptOutTable): Promise<readonly OptOut[]>;
  /** Insert a receipt row; `updated_at` is the database clock. */
  insertReceipt(receipt: DeliveryReceipt): Promise<void>;
  /** Rewrite a receipt's body and message id; `updated_at` is the database clock. */
  writeStatus(receipt: DeliveryReceipt): Promise<void>;
  /** Body of the row whose id or message id is `messageId`, or whose body names it. */
  findReceiptBody(messageId: string): Promise<unknown>;
  /** Rows with no `message_id` column value yet. */
  receiptsWithoutMessageId(): Promise<readonly StoredReceiptBody[]>;
  /** Set `message_id` on a row that still has none. */
  setMessageId(id: string, messageId: string): Promise<void>;
  /** Receipts touched at or after `since`, with the database clock. */
  receiptDelta(since: number): Promise<ReceiptDelta>;
}

/**
 * Reload overlap. A commit that lands while a read is in flight still
 * appears on the next pass because the cursor moves backward by this much.
 */
const RECEIPT_RELOAD_LAG_MS = 30_000;

/**
 * Build the ledger over a backend and load the current rows.
 *
 * @param backend - Durable rows
 */
export async function createChannelLedger(
  backend: ChannelLedgerBackend,
): Promise<PostgresChannelLedger> {
  const consents: OptOut[] = [];
  const bounces: OptOut[] = [];
  let chain: Promise<void> = Promise.resolve();

  function enqueue(work: () => Promise<void>): void {
    chain = chain.then(work, work);
  }

  async function drain(): Promise<void> {
    await chain;
  }

  function matches(rows: readonly OptOut[], subject: string, medium: ChannelMedium): boolean {
    return rows.some(
      (row) => row.subject === subject && (row.medium === "all" || row.medium === medium),
    );
  }

  function remember(
    rows: OptOut[],
    subject: string,
    medium: ChannelMedium | "all",
    at: number,
  ): void {
    const idx = rows.findIndex((row) => row.subject === subject && row.medium === medium);
    const next: OptOut = { subject, medium, at };
    if (idx >= 0) rows[idx] = next;
    else rows.push(next);
  }

  function forget(rows: OptOut[], subject: string, medium: ChannelMedium | "all"): void {
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.subject === subject && row.medium === medium) rows.splice(i, 1);
    }
  }

  const consent: ConsentStore = {
    isOptedOut(subject, medium) {
      return matches(consents, subject, medium);
    },
    optOut(subject, medium) {
      const at = Date.now();
      remember(consents, subject, medium, at);
      enqueue(() => backend.upsertOptOut("consent", subject, medium, at));
    },
    optIn(subject, medium) {
      forget(consents, subject, medium);
      enqueue(() => backend.deleteOptOut("consent", subject, medium));
    },
    list() {
      return [...consents];
    },
  };

  function reasonFor(
    subject: string,
    medium: ChannelMedium,
  ):
    | { readonly suppressed: true; readonly reason: SuppressionReason }
    | { readonly suppressed: false } {
    if (consent.isOptedOut(subject, medium)) return { suppressed: true, reason: "opted-out" };
    if (matches(bounces, subject, medium)) return { suppressed: true, reason: "prior-bounce" };
    return { suppressed: false };
  }

  const suppression: SuppressionStore = {
    consent,
    isSuppressed: reasonFor,
    optOut(subject, medium) {
      consent.optOut(subject, medium);
    },
    addPriorBounce(subject, medium) {
      const at = Date.now();
      remember(bounces, subject, medium, at);
      enqueue(() => backend.upsertOptOut("bounce", subject, medium, at));
    },
    clear(subject, medium) {
      consent.optIn(subject, medium);
      forget(bounces, subject, medium);
      enqueue(() => backend.deleteOptOut("bounce", subject, medium));
    },
    list() {
      const rows: SuppressionEntry[] = [];
      for (const row of consents) {
        rows.push({ subject: row.subject, medium: row.medium, reason: "opted-out", at: row.at });
      }
      for (const row of bounces) {
        rows.push({ subject: row.subject, medium: row.medium, reason: "prior-bounce", at: row.at });
      }
      return rows;
    },
  };

  const byId = new Map<string, DeliveryReceipt>();
  const byMessage = new Map<string, string>();
  /** `updated_at` cursor. Starts at 0 so legacy rows (`updated_at = 0`) load. */
  let cursor = 0;
  let reloading: Promise<void> | undefined;
  let messageIdBackfill: Promise<void> | undefined;

  function rememberReceipt(receipt: DeliveryReceipt): void {
    const prev = byId.get(receipt.id);
    if (prev?.messageId && prev.messageId !== receipt.messageId) {
      if (byMessage.get(prev.messageId) === receipt.id) byMessage.delete(prev.messageId);
    }
    byId.set(receipt.id, receipt);
    byMessage.set(receipt.id, receipt.id);
    if (receipt.messageId) byMessage.set(receipt.messageId, receipt.id);
  }

  function applyStatus(
    prev: DeliveryReceipt,
    patch: {
      readonly status: DeliveryReceipt["status"];
      readonly at?: number;
      readonly error?: string;
    },
  ): DeliveryReceipt {
    return {
      ...prev,
      status: patch.status,
      at: patch.at ?? prev.at,
      ...(patch.error !== undefined ? { error: patch.error } : {}),
    };
  }

  function findByMessageId(messageId: string): DeliveryReceipt | undefined {
    const id = byMessage.get(messageId);
    if (id === undefined) return undefined;
    return byId.get(id);
  }

  function parseReceipt(body: unknown): DeliveryReceipt | undefined {
    let parsed: unknown = body;
    if (typeof body === "string") {
      try {
        parsed = JSON.parse(body);
      } catch {
        return undefined;
      }
    } else if (body === null || typeof body !== "object") {
      return undefined;
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("id" in parsed) ||
      typeof parsed.id !== "string"
    ) {
      return undefined;
    }
    return parsed as DeliveryReceipt;
  }

  const receiptLedger = {
    record(receipt: DeliveryReceipt) {
      rememberReceipt(receipt);
      enqueue(() => backend.insertReceipt(receipt));
    },
    all() {
      return [...byId.values()];
    },
    forTemplate(template: string) {
      return [...byId.values()].filter((row) => row.template === template);
    },
    byMessageId(messageId: string) {
      return findByMessageId(messageId);
    },
    flush() {
      return drain();
    },
    updateStatus(
      messageId: string,
      patch: {
        readonly status: DeliveryReceipt["status"];
        readonly at?: number;
        readonly error?: string;
      },
    ) {
      const prev = findByMessageId(messageId);
      if (!prev) {
        return (async () => {
          const loaded = await receiptLedger.lookup(messageId);
          if (!loaded) return undefined;
          const next = applyStatus(loaded, patch);
          rememberReceipt(next);
          await backend.writeStatus(next);
          return next;
        })();
      }
      const next = applyStatus(prev, patch);
      rememberReceipt(next);
      enqueue(() => backend.writeStatus(next));
      return next;
    },
    async lookup(messageId: string): Promise<DeliveryReceipt | undefined> {
      const body = await backend.findReceiptBody(messageId);
      if (body === undefined) return undefined;
      const receipt = parseReceipt(body);
      if (!receipt) return undefined;
      rememberReceipt(receipt);
      return receipt;
    },
  } satisfies ReceiptLedger &
    ChannelReceiptLookup & {
      /** Drain queued receipt writes. The channel runtime awaits this after a status change. */
      flush(): Promise<void>;
    };

  async function loadOptOuts(table: OptOutTable, into: OptOut[]): Promise<void> {
    const rows = await backend.loadOptOuts(table);
    into.length = 0;
    into.push(...rows);
  }

  function backfillMessageIds(): Promise<void> {
    if (messageIdBackfill) return messageIdBackfill;
    const run = (async () => {
      const rows = await backend.receiptsWithoutMessageId();
      for (const row of rows) {
        const receipt = parseReceipt(row.body);
        const messageId = receipt?.messageId;
        if (!messageId) continue;
        await backend.setMessageId(row.id, messageId);
      }
    })().catch((err: unknown) => {
      messageIdBackfill = undefined;
      throw err;
    });
    messageIdBackfill = run;
    return run;
  }

  async function loadReceiptDelta(): Promise<void> {
    const delta = await backend.receiptDelta(cursor - RECEIPT_RELOAD_LAG_MS);
    for (const body of delta.bodies) {
      const receipt = parseReceipt(body);
      if (receipt) rememberReceipt(receipt);
    }
    if (delta.dbNow !== undefined) cursor = delta.dbNow;
  }

  async function reloadFromBackend(): Promise<void> {
    await drain();
    await loadOptOuts("consent", consents);
    await loadOptOuts("bounce", bounces);
    await backfillMessageIds();
    await loadReceiptDelta();
  }

  function reload(): Promise<void> {
    if (reloading) return reloading;
    const run = reloadFromBackend().finally(() => {
      if (reloading === run) reloading = undefined;
    });
    reloading = run;
    return run;
  }

  await reload();

  return { consent, suppression, receipts: receiptLedger, flush: drain, reload };
}
