/**
 * Postgres channel ledger — incremental receipt reload and cache-miss lookup.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fragment, raw, trusted } from "okmodel/pg";
import { asChannelSql } from "../../kernel/boot-bind/channel.ts";
import { sharedPostgresClient } from "../../drivers/postgres.ts";
import type { EngineDb } from "../../engine-state/db.ts";
import { openModelChannelLedger } from "../../engine-state/channel-ledger.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  openOkeSecondClient,
  type OkeModelVariant,
  type OkeTestModel,
} from "../../tables/test-helpers.ts";
import type { DeliveryReceipt } from "./receipts.ts";
import { createChannelRuntime } from "./runtime.ts";
import {
  openPostgresChannelLedger,
  type ChannelLedgerSql,
  type PostgresChannelLedger,
} from "./sql-ledger.ts";

const LIVE_URL =
  process.env.OKE_TEST_POSTGRES_URL?.trim() ||
  (process.env.OKE_TEST_POSTGRES === "1"
    ? (process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL)?.trim()
    : undefined);

interface StoredReceipt {
  readonly id: string;
  readonly body: string;
  readonly message_id: string | null;
  readonly updated_at: number;
}

interface LedgerSqlFake extends ChannelLedgerSql {
  /**
   * Set the fake database clock in milliseconds.
   *
   * @param ms - `clock_timestamp()` milliseconds
   */
  setNow(ms: number): void;
  /**
   * Insert a row without going through the ledger.
   *
   * @param row - Stored receipt
   */
  seedReceipt(row: StoredReceipt): void;
  /**
   * Pause the next incremental receipt read.
   *
   * @param gate - Resolves when the read may finish
   */
  holdNextDelta(gate: Promise<void>): void;
  /** Incremental receipt reads so far. */
  deltaReads(): number;
  /** Point lookups so far. */
  lookupReads(): number;
  /**
   * Read one stored row.
   *
   * @param id - Receipt id
   */
  receipt(id: string): StoredReceipt | undefined;
}

function receipt(
  overrides: Partial<DeliveryReceipt> & Pick<DeliveryReceipt, "id">,
): DeliveryReceipt {
  return {
    template: "note",
    to: "a@b.c",
    medium: "email",
    status: "sent",
    attempts: [],
    at: 1,
    ...overrides,
  };
}

/**
 * In-memory Postgres stand-in. Patterns are ordered so a specific statement
 * wins over a broader one. Anything else throws.
 */
function ledgerSqlFake(): LedgerSqlFake {
  let nowMs = 0;
  let deltaReadCount = 0;
  let lookupReadCount = 0;
  let nextDeltaHold: Promise<void> | undefined;
  const consent = new Map<string, { subject: string; medium: string; at: number }>();
  const bounce = new Map<string, { subject: string; medium: string; at: number }>();
  const receipts = new Map<string, StoredReceipt>();

  function sqlText(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
      return String(value);
    }
    throw new Error(`expected a SQL text binding, got ${typeof value}`);
  }

  function pair(params: readonly unknown[]): string {
    return `${sqlText(params[0])}\0${sqlText(params[1])}`;
  }

  const execHandlers: ReadonlyArray<{
    readonly pattern: RegExp;
    readonly run: (params: readonly unknown[]) => { changes: number };
  }> = [
    { pattern: /ADD COLUMN IF NOT EXISTS updated_at/, run: () => ({ changes: 0 }) },
    { pattern: /ADD COLUMN IF NOT EXISTS message_id/, run: () => ({ changes: 0 }) },
    {
      pattern: /CREATE INDEX IF NOT EXISTS oke_channel_receipt_message_id_idx/,
      run: () => ({ changes: 0 }),
    },
    {
      pattern: /CREATE INDEX IF NOT EXISTS oke_channel_receipt_updated_at_idx/,
      run: () => ({ changes: 0 }),
    },
    { pattern: /^CREATE TABLE/, run: () => ({ changes: 0 }) },
    {
      pattern: /INSERT INTO oke_channel_consent/,
      run: (params) => {
        consent.set(pair(params), {
          subject: sqlText(params[0]),
          medium: sqlText(params[1]),
          at: Number(params[2]),
        });
        return { changes: 1 };
      },
    },
    {
      pattern: /DELETE FROM oke_channel_consent/,
      run: (params) => {
        consent.delete(pair(params));
        return { changes: 1 };
      },
    },
    {
      pattern: /INSERT INTO oke_channel_bounce/,
      run: (params) => {
        bounce.set(pair(params), {
          subject: sqlText(params[0]),
          medium: sqlText(params[1]),
          at: Number(params[2]),
        });
        return { changes: 1 };
      },
    },
    {
      pattern: /DELETE FROM oke_channel_bounce/,
      run: (params) => {
        bounce.delete(pair(params));
        return { changes: 1 };
      },
    },
    {
      pattern: /UPDATE oke_channel_receipt SET message_id/,
      run: (params) => {
        const id = sqlText(params[1]);
        const prev = receipts.get(id);
        if (!prev || prev.message_id != null) return { changes: 0 };
        receipts.set(id, { ...prev, message_id: sqlText(params[0]) });
        return { changes: 1 };
      },
    },
    {
      pattern: /INSERT INTO oke_channel_receipt/,
      run: (params) => {
        const id = sqlText(params[0]);
        receipts.set(id, {
          id,
          body: sqlText(params[1]),
          message_id: params[2] == null ? null : sqlText(params[2]),
          updated_at: nowMs,
        });
        return { changes: 1 };
      },
    },
    {
      pattern: /UPDATE oke_channel_receipt/,
      run: (params) => {
        const id = sqlText(params[2]);
        const prev = receipts.get(id);
        if (!prev) return { changes: 0 };
        receipts.set(id, {
          id,
          body: sqlText(params[0]),
          message_id: params[1] == null ? null : sqlText(params[1]),
          updated_at: nowMs,
        });
        return { changes: 1 };
      },
    },
  ];

  const queryHandlers: ReadonlyArray<{
    readonly pattern: RegExp;
    readonly run: (params: readonly unknown[]) => Promise<Record<string, unknown>[]>;
  }> = [
    {
      pattern: /WHERE message_id IS NULL/,
      run: () =>
        Promise.resolve(
          [...receipts.values()]
            .filter((row) => row.message_id == null)
            .map((row) => ({ id: row.id, body: row.body })),
        ),
    },
    {
      pattern: /WHERE id = \? OR message_id = \?/,
      run: (params) => {
        lookupReadCount += 1;
        const key = sqlText(params[0]);
        const needle = sqlText(params[2]);
        const found = [...receipts.values()].find(
          (row) =>
            row.id === key ||
            row.message_id === key ||
            (needle.length > 0 && row.body.includes(needle)),
        );
        if (!found) return Promise.resolve([]);
        return Promise.resolve([
          {
            id: found.id,
            body: found.body,
            message_id: found.message_id,
            updated_at: found.updated_at,
          },
        ]);
      },
    },
    {
      pattern: /oke_channel_receipt/,
      run: async (params) => {
        deltaReadCount += 1;
        const hold = nextDeltaHold;
        nextDeltaHold = undefined;
        if (hold) await hold;
        const since = Number(params[0]);
        const matched = [...receipts.values()].filter((row) => row.updated_at >= since);
        if (matched.length === 0) return [{ db_now: nowMs }];
        return matched.map((row) => ({
          id: row.id,
          body: row.body,
          message_id: row.message_id,
          updated_at: row.updated_at,
          db_now: nowMs,
        }));
      },
    },
    {
      pattern: /oke_channel_consent/,
      run: () => Promise.resolve([...consent.values()]),
    },
    {
      pattern: /oke_channel_bounce/,
      run: () => Promise.resolve([...bounce.values()]),
    },
  ];

  function match<T>(
    sql: string,
    handlers: ReadonlyArray<{
      readonly pattern: RegExp;
      readonly run: (params: readonly unknown[]) => T;
    }>,
    params: readonly unknown[],
  ): T {
    for (const handler of handlers) {
      if (handler.pattern.test(sql)) return handler.run(params);
    }
    throw new Error(`unknown SQL: ${sql}`);
  }

  return {
    async query(sql, params = []) {
      return match(sql, queryHandlers, params);
    },
    async exec(sql, params = []) {
      return match(sql, execHandlers, params);
    },
    setNow(ms) {
      nowMs = ms;
    },
    seedReceipt(row) {
      receipts.set(row.id, row);
    },
    holdNextDelta(gate) {
      nextDeltaHold = gate;
    },
    deltaReads() {
      return deltaReadCount;
    },
    lookupReads() {
      return lookupReadCount;
    },
    receipt(id) {
      return receipts.get(id);
    },
  };
}

/** What a ledger suite needs from the database behind it, whichever implementation runs. */
interface LedgerFixture {
  /** Open another ledger on the same database (a second instance). */
  open(): Promise<PostgresChannelLedger>;
  /**
   * Insert or replace a stored receipt row without going through the ledger.
   *
   * @param row - Stored receipt
   */
  seedReceipt(row: StoredReceipt): Promise<void>;
  /**
   * Read one stored row.
   *
   * @param id - Receipt id
   */
  receipt(id: string): Promise<StoredReceipt | undefined>;
  /**
   * Set the fake database clock. Only the SQL fake has one; a real database keeps its own.
   *
   * @param ms - `clock_timestamp()` milliseconds
   */
  setNow(ms: number): void;
  /**
   * Pause the next incremental receipt read.
   *
   * @param gate - Resolves when the read may finish
   */
  holdNextDelta(gate: Promise<void>): void;
  /** Incremental receipt reads so far. */
  deltaReads(): number;
  /** Point lookups so far. */
  lookupReads(): number;
  /** Release the database. */
  close(): Promise<void>;
}

interface LedgerImpl {
  readonly name: string;
  /** The model variants run on a real database; the fake is SQL-text specific. */
  readonly model: boolean;
  make(): Promise<LedgerFixture>;
}

const legacyImpl: LedgerImpl = {
  name: "sql (legacy)",
  model: false,
  async make() {
    const sql = ledgerSqlFake();
    return {
      open: () => openPostgresChannelLedger(sql),
      seedReceipt: async (row) => sql.seedReceipt(row),
      receipt: async (id) => sql.receipt(id),
      setNow: (ms) => sql.setNow(ms),
      holdNextDelta: (gate) => sql.holdNextDelta(gate),
      deltaReads: () => sql.deltaReads(),
      lookupReads: () => sql.lookupReads(),
      close: async () => {},
    };
  },
};

/**
 * The engine tables on a real database, with the receipt table's `find`
 * wrapped so a suite can count and hold the delta read and count lookups.
 */
function modelImpl(variant: OkeModelVariant): LedgerImpl {
  return {
    name: `okmodel (${variant.name})`,
    model: true,
    async make() {
      const harness = await variant.open();
      const table = harness.db.oke_channel_receipt;
      let deltaReadCount = 0;
      let lookupReadCount = 0;
      let nextDeltaHold: Promise<void> | undefined;
      const counting = {
        ...table,
        async find(args: { where?: { updatedAt?: unknown }; limit?: number }) {
          if (args.where?.updatedAt !== undefined) {
            deltaReadCount += 1;
            const hold = nextDeltaHold;
            nextDeltaHold = undefined;
            if (hold) await hold;
          } else if (args.limit === 1) {
            lookupReadCount += 1;
          }
          return (table.find as (a: unknown) => Promise<unknown>)(args);
        },
      };
      const db = { ...harness.db, oke_channel_receipt: counting } as unknown as EngineDb;
      return {
        open: () => openModelChannelLedger(db),
        async seedReceipt(row) {
          await table.insert(
            { id: row.id, body: row.body, messageId: row.message_id, updatedAt: row.updated_at },
            { onConflict: { on: "id", update: ["body", "messageId", "updatedAt"] } },
          );
        },
        async receipt(id) {
          const row = await table.one({ where: { id } });
          return row === null
            ? undefined
            : { id: row.id, body: row.body, message_id: row.messageId, updated_at: row.updatedAt };
        },
        // A real database has its own clock; legacy cases that move it assert nothing about the date.
        setNow: () => {},
        holdNextDelta: (gate) => {
          nextDeltaHold = gate;
        },
        deltaReads: () => deltaReadCount,
        lookupReads: () => lookupReadCount,
        close: () => harness.close(),
      };
    },
  };
}

const impls: readonly LedgerImpl[] = [legacyImpl, ...okeModelVariants().map(modelImpl)];

/** Database clock in epoch ms, read through the engine receipt table. */
class DbClock {
  db_now = 0;
}
async function databaseNow(db: EngineDb): Promise<number> {
  const [row] = await raw(
    trusted(db.oke_channel_receipt, "test: database clock"),
    DbClock,
    "read",
    fragment`SELECT (extract(epoch from clock_timestamp())*1000)::bigint AS db_now`,
  );
  return Number(row?.db_now);
}

describe("postgres channel receipt ledger", () => {
  test("unknown SQL throws", async () => {
    // The SQL fake guards statement text; the model path has no SQL text to guard.
    const sql = ledgerSqlFake();
    await expect(sql.query("SELECT 1")).rejects.toThrow(/unknown SQL/);
    await expect(sql.exec("DROP TABLE oke_channel_receipt")).rejects.toThrow(/unknown SQL/);
  });

  for (const impl of impls) {
    describe(impl.name, () => {
      let fx: LedgerFixture;
      beforeEach(async () => {
        fx = await impl.make();
      });
      afterEach(async () => {
        await fx.close();
      });

      test("incremental reload keeps a receipt that was not in the delta", async () => {
        await fx.seedReceipt({
          id: "keep",
          body: JSON.stringify(receipt({ id: "keep", messageId: "keep-m" })),
          message_id: "keep-m",
          updated_at: 0,
        });
        fx.setNow(100_000);
        const ledger = await fx.open();
        expect(ledger.receipts.byMessageId("keep-m")?.id).toBe("keep");

        fx.setNow(200_000);
        await fx.seedReceipt({
          id: "keep",
          body: JSON.stringify(receipt({ id: "keep", messageId: "keep-m", template: "rewritten" })),
          message_id: "keep-m",
          updated_at: 0,
        });
        await ledger.reload();

        expect(ledger.receipts.byMessageId("keep-m")?.template).toBe("note");
        expect(ledger.receipts.all().map((row) => row.id)).toEqual(["keep"]);
      });

      test("a status update reloads onto a second ledger without clearing", async () => {
        await fx.seedReceipt({
          id: "keep",
          body: JSON.stringify(receipt({ id: "keep", messageId: "keep-m" })),
          message_id: "keep-m",
          updated_at: 0,
        });
        fx.setNow(100_000);
        const writer = await fx.open();
        const reader = await fx.open();
        writer.receipts.record(receipt({ id: "r1", messageId: "m1", status: "sent" }));
        await writer.flush();
        expect(
          (await writer.receipts.updateStatus("m1", { status: "hard-bounce", at: 5 }))?.status,
        ).toBe("hard-bounce");
        await writer.flush();

        fx.setNow(200_000);
        await fx.seedReceipt({
          id: "keep",
          body: JSON.stringify(receipt({ id: "keep", messageId: "keep-m", template: "rewritten" })),
          message_id: "keep-m",
          updated_at: 0,
        });
        await reader.reload();

        expect(reader.receipts.byMessageId("keep-m")?.template).toBe("note");
        expect(reader.receipts.byMessageId("m1")?.status).toBe("hard-bounce");
        expect(reader.receipts.all()).toHaveLength(2);
      });

      test("a message id miss loads the row instead of synthesizing", async () => {
        fx.setNow(1_000);
        const writer = await fx.open();
        const reader = await fx.open();
        writer.receipts.record(
          receipt({ id: "r1", messageId: "provider-1", template: "note", to: "a@b.c" }),
        );
        await writer.flush();
        expect(reader.receipts.byMessageId("provider-1")).toBeUndefined();

        const runtime = createChannelRuntime({
          receipts: reader.receipts,
          suppression: reader.suppression,
        });
        const result = await runtime.ingestOutcome({
          messageId: "provider-1",
          state: "hard-bounce",
          medium: "email",
        });

        expect(fx.lookupReads()).toBe(1);
        expect(result.id).toBe("r1");
        expect(result.template).toBe("note");
        expect(result.status).toBe("hard-bounce");
        await reader.flush();
        const stored = JSON.parse((await fx.receipt("r1"))?.body ?? "{}") as DeliveryReceipt;
        expect(stored.status).toBe("hard-bounce");
        expect(reader.receipts.all()).toHaveLength(1);
      });

      test("updateStatus on a cache miss writes the stored body", async () => {
        const writer = await fx.open();
        const reader = await fx.open();
        writer.receipts.record(receipt({ id: "r1", messageId: "m1", status: "sent" }));
        await writer.flush();
        expect(reader.receipts.byMessageId("m1")).toBeUndefined();
        expect(
          await reader.receipts.updateStatus("m1", { status: "hard-bounce", at: 9 }),
        ).toMatchObject({
          id: "r1",
          status: "hard-bounce",
        });
        const stored = JSON.parse((await fx.receipt("r1"))?.body ?? "{}") as DeliveryReceipt;
        expect(stored.status).toBe("hard-bounce");
        expect(stored.at).toBe(9);
        expect(reader.receipts.byMessageId("m1")?.status).toBe("hard-bounce");
        expect(reader.receipts.all()).toHaveLength(1);
      });

      test("a cold ledger updates a receipt whose message id is only in the body", async () => {
        const reader = await fx.open();
        const stored = receipt({
          id: "r1",
          messageId: "provider-1",
          status: "sent",
          template: "note",
          to: "a@b.c",
        });
        await fx.seedReceipt({
          id: "r1",
          body: JSON.stringify(stored),
          message_id: null,
          updated_at: 1,
        });
        expect(reader.receipts.byMessageId("provider-1")).toBeUndefined();

        const runtime = createChannelRuntime({
          receipts: reader.receipts,
          suppression: reader.suppression,
        });
        const result = await runtime.ingestOutcome({
          messageId: "provider-1",
          state: "hard-bounce",
          medium: "email",
        });

        expect(result.id).toBe("r1");
        expect(result.status).toBe("hard-bounce");
        const body = JSON.parse((await fx.receipt("r1"))?.body ?? "{}") as DeliveryReceipt;
        expect(body.status).toBe("hard-bounce");
        expect(reader.receipts.all()).toHaveLength(1);
      });

      test("legacy updated_at 0 rows are included on the first reload", async () => {
        const legacy = receipt({ id: "legacy", messageId: "leg-1", template: "note" });
        await fx.seedReceipt({
          id: "legacy",
          body: JSON.stringify(legacy),
          message_id: null,
          updated_at: 0,
        });
        fx.setNow(5_000);
        const ledger = await fx.open();

        expect(ledger.receipts.byMessageId("leg-1")?.id).toBe("legacy");
        expect((await fx.receipt("legacy"))?.message_id).toBe("leg-1");
      });

      test("a second reload waits for the in-flight read", async () => {
        const ledger = await fx.open();
        const before = fx.deltaReads();
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        fx.holdNextDelta(gate);
        const first = ledger.reload();
        const second = ledger.reload();
        release();
        await Promise.all([first, second]);
        expect(fx.deltaReads()).toBe(before + 1);
      });
    });
  }
});

for (const variant of okeModelVariants()) {
  describe(`okmodel channel ledger — ${variant.name}`, () => {
    let harness: OkeTestModel;
    beforeEach(async () => {
      harness = await variant.open();
    });
    afterEach(async () => {
      await harness.close();
    });
    const db = (): EngineDb => harness.db as unknown as EngineDb;

    test("a message id with LIKE and escape characters is found in the body", async () => {
      const messageId = "50%_off\\done_%";
      const decoy = "50xxoffxdonexx";
      const table = harness.db.oke_channel_receipt;
      for (const [id, mid] of [
        ["wild", messageId],
        ["decoy", decoy],
      ] as const) {
        await table.insert({
          id,
          body: JSON.stringify(receipt({ id, messageId: mid, status: "sent" })),
          messageId: null,
          updatedAt: 1,
        });
      }
      const ledger = await openModelChannelLedger(db());
      // Opening backfills message_id; clear it so only the body names the id.
      await table.update({ where: { id: "wild" }, set: { messageId: null } });
      await table.update({ where: { id: "decoy" }, set: { messageId: null } });
      expect((await ledger.receipts.lookup(messageId))?.id).toBe("wild");
      expect((await ledger.receipts.lookup(decoy))?.id).toBe("decoy");
      // `%` and `_` match themselves, not any text.
      expect(await ledger.receipts.lookup("50%_off")).toBeUndefined();
      expect(await ledger.receipts.lookup("5")).toBeUndefined();
    });

    test("writes stamp updated_at with the database clock", async () => {
      const ledger = await openModelChannelLedger(db());
      const before = await databaseNow(db());
      ledger.receipts.record(receipt({ id: "r1", messageId: "m1" }));
      await ledger.flush();
      const afterInsert = await databaseNow(db());
      const inserted = await harness.db.oke_channel_receipt.one({ where: { id: "r1" } });
      expect(inserted?.updatedAt).toBeGreaterThanOrEqual(before);
      expect(inserted?.updatedAt).toBeLessThanOrEqual(afterInsert);

      await ledger.receipts.updateStatus("m1", { status: "hard-bounce", at: 3 });
      await ledger.flush();
      const afterUpdate = await databaseNow(db());
      const updated = await harness.db.oke_channel_receipt.one({ where: { id: "r1" } });
      expect(updated?.updatedAt).toBeGreaterThanOrEqual(inserted!.updatedAt);
      expect(updated?.updatedAt).toBeLessThanOrEqual(afterUpdate);
      expect(updated?.messageId).toBe("m1");
    });

    test("the reload cursor is the database clock: an old row stays out, a fresh one comes in", async () => {
      const reader = await openModelChannelLedger(db());
      const writer = await openModelChannelLedger(db());
      await harness.db.oke_channel_receipt.insert({
        id: "old",
        body: JSON.stringify(receipt({ id: "old", messageId: "old-m" })),
        messageId: "old-m",
        updatedAt: 1,
      });
      writer.receipts.record(receipt({ id: "fresh", messageId: "fresh-m" }));
      await writer.flush();
      await reader.reload();
      expect(reader.receipts.byMessageId("fresh-m")?.id).toBe("fresh");
      expect(reader.receipts.byMessageId("old-m")).toBeUndefined();
    });

    test("rows with no message_id are backfilled from the body on open", async () => {
      const table = harness.db.oke_channel_receipt;
      await table.insert({
        id: "a",
        body: JSON.stringify(receipt({ id: "a", messageId: "ma" })),
        messageId: null,
        updatedAt: 0,
      });
      await table.insert({
        id: "b",
        body: JSON.stringify(receipt({ id: "b" })),
        messageId: null,
        updatedAt: 0,
      });
      await table.insert({ id: "c", body: "not json", messageId: null, updatedAt: 0 });
      const ledger = await openModelChannelLedger(db());
      expect((await table.one({ where: { id: "a" } }))?.messageId).toBe("ma");
      expect((await table.one({ where: { id: "b" } }))?.messageId).toBeNull();
      expect((await table.one({ where: { id: "c" } }))?.messageId).toBeNull();
      expect(
        ledger.receipts
          .all()
          .map((row) => row.id)
          .sort(),
      ).toEqual(["a", "b"]);
    });

    test("opt-outs and bounces persist, reload onto a second ledger, and clear", async () => {
      const first = await openModelChannelLedger(db());
      first.consent.optOut("a@b.c", "email");
      first.consent.optOut("c@d.e", "all");
      first.suppression.addPriorBounce("x@y.z", "sms");
      await first.flush();

      const second = await openModelChannelLedger(db());
      expect(second.consent.isOptedOut("a@b.c", "email")).toBe(true);
      expect(second.consent.isOptedOut("a@b.c", "sms")).toBe(false);
      expect(second.consent.isOptedOut("c@d.e", "sms")).toBe(true);
      expect(second.suppression.isSuppressed("x@y.z", "sms")).toEqual({
        suppressed: true,
        reason: "prior-bounce",
      });

      // A second write of the same pair updates in place.
      first.consent.optOut("a@b.c", "email");
      await first.flush();
      expect(await harness.db.oke_channel_consent.count()).toBe(2);

      second.consent.optIn("a@b.c", "email");
      second.suppression.clear("x@y.z", "sms");
      await second.flush();
      await first.reload();
      expect(first.consent.isOptedOut("a@b.c", "email")).toBe(false);
      expect(first.suppression.isSuppressed("x@y.z", "sms")).toEqual({ suppressed: false });
      expect(first.consent.isOptedOut("c@d.e", "email")).toBe(true);
      expect(await harness.db.oke_channel_bounce.count()).toBe(0);
    });
  });
}

describe.skipIf(!OKE_TEST_POSTGRES_URL)("okmodel channel ledger — two postgres clients", () => {
  test("a ledger on its own connection sees the other's writes after reload", async () => {
    const variant = okeModelVariants().find((v) => v.name === "postgres")!;
    const harness = await variant.open();
    const second = openOkeSecondClient();
    try {
      const writer = await openModelChannelLedger(harness.db as unknown as EngineDb);
      const reader = await openModelChannelLedger(second as unknown as EngineDb);
      writer.receipts.record(receipt({ id: "r1", messageId: "m1", status: "sent" }));
      writer.consent.optOut("a@b.c", "email");
      await writer.flush();
      expect(reader.receipts.byMessageId("m1")).toBeUndefined();
      expect(
        await reader.receipts.updateStatus("m1", { status: "hard-bounce", at: 2 }),
      ).toMatchObject({ id: "r1", status: "hard-bounce" });
      await reader.flush();
      await writer.reload();
      expect(writer.receipts.byMessageId("m1")?.status).toBe("hard-bounce");
      expect(writer.consent.isOptedOut("a@b.c", "email")).toBe(true);
    } finally {
      await second.close();
      await harness.close();
    }
  });
});

describe.skipIf(!LIVE_URL)("channel ledger — two postgres connections", () => {
  test("a ledger that has not reloaded still updates the stored receipt", async () => {
    const sql = asChannelSql(sharedPostgresClient(LIVE_URL!));
    // The legacy ledger creates its tables on open. Drop the ones this test created, so
    // a later suite that applies the engine tables (okmodel `testing`) finds none.
    const ledgerTables = ["oke_channel_consent", "oke_channel_bounce", "oke_channel_receipt"];
    const created: string[] = [];
    for (const name of ledgerTables) {
      const found = await sql.query(`SELECT to_regclass(?) AS found`, [name]);
      if (found[0]?.found == null) created.push(name);
    }
    const writer = await openPostgresChannelLedger(sql);
    const reader = await openPostgresChannelLedger(sql);
    const id = `r-${crypto.randomUUID()}`;
    const messageId = `m-${crypto.randomUUID()}`;
    const directId = `r-${crypto.randomUUID()}`;
    const directMessage = `m-${crypto.randomUUID()}`;
    try {
      writer.receipts.record(
        receipt({ id, messageId, status: "sent", template: "note", to: "a@b.c" }),
      );
      writer.receipts.record(
        receipt({ id: directId, messageId: directMessage, status: "sent", template: "note" }),
      );
      await writer.flush();
      expect(reader.receipts.byMessageId(messageId)).toBeUndefined();

      const runtime = createChannelRuntime({
        receipts: reader.receipts,
        suppression: reader.suppression,
      });
      const result = await runtime.ingestOutcome({
        messageId,
        state: "hard-bounce",
        medium: "email",
      });
      expect(result.id).toBe(id);
      expect(result.status).toBe("hard-bounce");
      expect(
        await reader.receipts.updateStatus(directMessage, { status: "fallback", at: 4 }),
      ).toMatchObject({ id: directId, status: "fallback" });

      const rows = await sql.query(
        `SELECT id, body FROM oke_channel_receipt WHERE id = ? OR id = ?`,
        [id, directId],
      );
      const byId = new Map(
        rows.map((row) => {
          const body = JSON.parse(String(row.body)) as DeliveryReceipt;
          return [String(row.id), body] as const;
        }),
      );
      expect(byId.get(id)?.status).toBe("hard-bounce");
      expect(byId.get(directId)?.status).toBe("fallback");
      expect(reader.receipts.byMessageId(directMessage)?.status).toBe("fallback");
    } finally {
      await sql.exec(`DELETE FROM oke_channel_receipt WHERE id = ? OR id = ?`, [id, directId]);
      for (const name of created) await sql.exec(`DROP TABLE IF EXISTS ${name}`);
    }
  });
});

if (!LIVE_URL) {
  test("skip: channel ledger live postgres (set OKE_TEST_POSTGRES_URL or OKE_TEST_POSTGRES=1 + DATABASE_URL)", () => {
    expect(LIVE_URL).toBeUndefined();
  });
}
