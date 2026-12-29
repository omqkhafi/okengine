/**
 * JournalStore behaviour on every implementation: the SQL driver over its
 * in-memory fake, and the OKModel store on PGlite and, when
 * `OKE_TEST_POSTGRES_URL` is set, on real PostgreSQL. Live multi-process boot
 * chaos lives in `src/elements/clock/journal-boot.test.ts` (same URL gate as clock).
 * The racing cases run where there is more than one connection; PGlite has one.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { gte } from "okmodel/pg";

import { engineDb } from "../engine-state/db.ts";
import { createModelJournalStore } from "../engine-state/journal.ts";
import { OkeError } from "../kernel/errors.ts";
import {
  clearJournalHeartbeats,
  createJournal,
  type JournalLeaseStore,
  type JournalRun,
  type JournalStore,
} from "../kernel/journal.ts";
import { okeModelVariants } from "../tables/test-helpers.ts";
import {
  createPostgresJournalFake,
  createPostgresJournalStore,
  postgresJournalStatements,
  type BunJournalClient,
} from "./journal-postgres.ts";
import type { PostgresQueryResult } from "./postgres.ts";

/** A store under test, as every implementation presents it. */
type TestStore = JournalStore & JournalLeaseStore & { readonly writeBytes: number };

/** One implementation the behaviour suite runs against. */
interface JournalVariant {
  readonly name: string;
  /** More than one connection: racing claims are real. */
  readonly concurrent: boolean;
  open(): Promise<{
    readonly store: () => TestStore;
    /** Forget every run, as a fresh database would. */
    reset(): Promise<void>;
    close(): Promise<void>;
  }>;
}

const journalVariants: readonly JournalVariant[] = [
  {
    name: "sql driver (fake)",
    concurrent: true,
    async open() {
      let current = await createPostgresJournalStore({
        sql: createPostgresJournalFake(),
      });
      return {
        store: () => current,
        reset: async () => {
          current = await createPostgresJournalStore({
            sql: createPostgresJournalFake(),
          });
        },
        close: () => current.close(),
      };
    },
  },
  ...okeModelVariants().map((variant): JournalVariant => ({
    name: `okmodel (${variant.name})`,
    concurrent: variant.name === "postgres",
    async open() {
      const harness = await variant.open();
      const db = engineDb(harness.db);
      const store = createModelJournalStore(db);
      return {
        store: () => store,
        reset: async () => {
          await db.oke_journal_entries.delete({ where: { seq: gte(0) } });
          await db.oke_journal_runs.delete({ where: { createdAt: gte(0) } });
          await db.oke_idempotency.delete({ where: { createdAt: gte(0) } });
        },
        close: () => harness.close(),
      };
    },
  })),
];

function seedRun(patch: Partial<JournalRun> & { id: string }): JournalRun {
  return {
    flow: "charge",
    input: undefined,
    status: "running",
    entries: [],
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  };
}

for (const variant of journalVariants) {
  describe(`JournalStore — ${variant.name}`, () => {
    let opened: Awaited<ReturnType<JournalVariant["open"]>>;
    beforeAll(async () => {
      opened = await variant.open();
    }, 60_000);
    afterAll(async () => {
      await opened.close();
    });
    beforeEach(async () => {
      await opened.reset();
    });
    // A leased session renews its lease on a timer; none may outlive its database.
    afterEach(() => clearJournalHeartbeats());
    const racing = test.skipIf(!variant.concurrent);

    test("put / get / list round-trip incl. lease + sleep fields", async () => {
      const store = opened.store();
      await store.put(
        seedRun({
          id: "r1",
          input: { orderId: "o1" },
          entries: [
            {
              kind: "step",
              name: "create-intent",
              value: { id: "pi_1" },
              at: 2,
            },
            {
              kind: "sleep",
              label: "verify",
              duration: "7d",
              wakeAt: 1000,
              at: 3,
            },
          ],
          status: "sleeping",
          wakeAt: 1000,
          lockedBy: "inst-a",
          leaseExpiresAt: 500,
          output: { ok: true },
        }),
      );
      const row = await store.get("r1");
      expect(row?.flow).toBe("charge");
      expect(row?.input).toEqual({ orderId: "o1" });
      expect(row?.entries).toHaveLength(2);
      expect(row?.status).toBe("sleeping");
      expect(row?.wakeAt).toBe(1000);
      expect(row?.lockedBy).toBe("inst-a");
      expect(row?.leaseExpiresAt).toBe(500);
      expect(row?.output).toEqual({ ok: true });
      expect(await store.list()).toHaveLength(1);
    });

    racing("acquireLease: exactly one of two racing claimants wins", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "race" }));

      const a = store.acquireLease("race", "a", 1_000, 500);
      const b = store.acquireLease("race", "b", 1_000, 500);
      const [wa, wb] = await Promise.all([a, b]);
      expect([wa, wb].filter(Boolean)).toHaveLength(1);

      const row = await store.get("race");
      expect(row?.lockedBy).toBe(wa ? "a" : "b");
      expect(row?.leaseExpiresAt).toBe(1_500);
    });

    test("acquireLease: expired lease is reclaimed lazily (no sweeper)", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "reclaim", lockedBy: "dead", leaseExpiresAt: 100 }));

      expect(await store.acquireLease("reclaim", "survivor", 100, 50)).toBe(true);
      const row = await store.get("reclaim");
      expect(row?.lockedBy).toBe("survivor");
      expect(row?.leaseExpiresAt).toBe(150);
    });

    test("acquireLease: live lease blocks other instance; same holder renews", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "held" }));
      expect(await store.acquireLease("held", "leader", 0, 1_000)).toBe(true);
      expect(await store.acquireLease("held", "other", 100, 1_000)).toBe(false);
      expect(await store.acquireLease("held", "leader", 100, 1_000)).toBe(true);
    });

    test("claimDueSleep: claims due sleep, skips future + live-leased", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "future", status: "sleeping", wakeAt: 10_000 }));
      await store.put(
        seedRun({
          id: "leased",
          status: "sleeping",
          wakeAt: 100,
          lockedBy: "other",
          leaseExpiresAt: 9_000,
        }),
      );
      await store.put(seedRun({ id: "due", status: "sleeping", wakeAt: 100 }));
      await store.put(seedRun({ id: "done", status: "completed" }));

      const claimed = await store.claimDueSleep("me", 1_000, 500);
      expect(claimed?.id).toBe("due");
      const row = await store.get("due");
      expect(row?.lockedBy).toBe("me");
      expect(row?.leaseExpiresAt).toBe(1_500);

      // Nothing else claimable.
      expect(await store.claimDueSleep("me", 1_000, 500)).toBeUndefined();
    });

    racing("claimDueSleep: two racing claims hand the run to exactly one instance", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "due", status: "sleeping", wakeAt: 100 }));

      const [a, b] = await Promise.all([
        store.claimDueSleep("a", 1_000, 500),
        store.claimDueSleep("b", 1_000, 500),
      ]);
      const winners = [a, b].filter((r) => r?.id === "due");
      expect(winners).toHaveLength(1);
    });

    test("claimDueSleep: expired lease on a sleeping run is reclaimable", async () => {
      const store = opened.store();
      await store.put(
        seedRun({
          id: "stale",
          status: "sleeping",
          wakeAt: 100,
          lockedBy: "dead",
          leaseExpiresAt: 50,
        }),
      );
      const claimed = await store.claimDueSleep("survivor", 1_000, 500);
      expect(claimed?.id).toBe("stale");
      expect((await store.get("stale"))?.lockedBy).toBe("survivor");
    });

    test("listOrphans: running/sleeping/compensating without a live lease; never completed", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "running-unlocked" }));
      await store.put(
        seedRun({
          id: "running-expired",
          lockedBy: "dead",
          leaseExpiresAt: 10,
        }),
      );
      await store.put(
        seedRun({
          id: "running-live",
          lockedBy: "alive",
          leaseExpiresAt: 9_000,
        }),
      );
      await store.put(seedRun({ id: "sleeping-future", status: "sleeping", wakeAt: 99_000 }));
      await store.put(seedRun({ id: "compensating-open", status: "compensating" }));
      await store.put(seedRun({ id: "done", status: "completed" }));

      const orphans = (await store.listOrphans(1_000)).map((r) => r.id);
      expect(orphans).toContain("running-unlocked");
      expect(orphans).toContain("running-expired");
      expect(orphans).toContain("sleeping-future");
      expect(orphans).toContain("compensating-open");
      expect(orphans).not.toContain("running-live");
      expect(orphans).not.toContain("done");
    });

    test("releaseLease: holder releases; other holder cannot", async () => {
      const store = opened.store();
      await store.put(seedRun({ id: "r", lockedBy: "a", leaseExpiresAt: 500 }));

      await store.releaseLease("r", "b");
      expect((await store.get("r"))?.lockedBy).toBe("a");

      await store.releaseLease("r", "a");
      const row = await store.get("r");
      expect(row?.lockedBy).toBeUndefined();
      expect(row?.leaseExpiresAt).toBeUndefined();
    });

    test("step writes stay linear as the journal grows", async () => {
      const store = opened.store();
      const journal = createJournal({ store, now: () => 1, codeVersion: "v1" });
      const session = await journal.start("long");
      const steps = 40;
      const payload = "x".repeat(200);
      for (let i = 0; i < steps; i++) {
        await session.step(`s${i}`, () => payload);
      }
      const perStep = JSON.stringify({
        kind: "step",
        name: "s0",
        value: payload,
        at: 1,
      }).length;
      expect(store.writeBytes).toBeLessThan(steps * (perStep + 80) * 3);
      const row = await store.get(session.runId);
      expect(row?.entries).toHaveLength(steps);
    });

    test("a stale fence cannot append, and an identical append is a no-op", async () => {
      const store = opened.store();
      const journal = createJournal({
        store,
        now: () => 1_000,
        codeVersion: "v1",
        lease: { instanceId: "A", leaseMs: 5_000 },
      });
      const session = await journal.start("charge");
      await session.step("one", () => 1);
      const entry = { kind: "step" as const, name: "one", value: 1, at: 1_000 };
      const append = store.appendEntry;
      if (!append) throw new Error("appendEntry missing");
      await append(session.runId, 0, entry, {
        lockedBy: "A",
        leaseToken: 1,
        now: 1_000,
      });
      await expect(
        append(
          session.runId,
          1,
          { kind: "step", name: "two", value: 2, at: 1_000 },
          { lockedBy: "A", leaseToken: 99, now: 1_000 },
        ),
      ).rejects.toBeInstanceOf(OkeError);
      expect((await store.get(session.runId))?.entries).toHaveLength(1);
      expect((await store.get(session.runId))?.leaseToken).toBe(1);
    });

    test("cas rewrites only the entries that changed", async () => {
      const store = opened.store();
      await store.put(
        seedRun({
          id: "cas",
          lockedBy: "A",
          leaseExpiresAt: 5_000,
          leaseToken: 1,
          entries: [
            { kind: "step", name: "a", value: 1, at: 1 },
            { kind: "step", name: "b", value: 2, at: 1 },
            { kind: "step", name: "c", value: 3, at: 1 },
          ],
        }),
      );
      const before = store.writeBytes;
      const result = await store.cas("cas", "A", 1_000, 5_000, (run) => ({
        ...run,
        entries: run.entries.map((item) =>
          item.kind === "step" && item.name === "b" ? { ...item, value: 9 } : item,
        ),
      }));
      expect(result).toBe("ok");
      const row = await store.get("cas");
      expect(row?.entries[1]).toMatchObject({ value: 9 });
      expect(row?.entries[0]).toMatchObject({ value: 1 });
      expect(store.writeBytes - before).toBeLessThan(JSON.stringify(row?.entries).length);
    });
  });
}

describe("postgres journal fake", () => {
  test("every journal statement matches the fake, and an unknown statement does not", async () => {
    const sql = createPostgresJournalFake();
    const pad = Array.from({ length: 20 }, () => 0);
    for (const statement of postgresJournalStatements()) {
      const run = /^\s*SELECT/i.test(statement)
        ? sql.query(statement, pad)
        : sql.exec(statement, pad);
      try {
        await run;
      } catch (err) {
        expect(String(err)).not.toContain("unsupported");
      }
    }
    await expect(sql.exec("UPDATE oke.oke_journal_runs SET nope = 1")).rejects.toThrow(
      /unsupported/,
    );
    await sql.close();
  });

  test("a Bun UPDATE array with count and no changes is one affected row", async () => {
    const client: BunJournalClient = {
      async unsafe(statement) {
        // The table check reads the catalog; the tables are there.
        if (/to_regclass/i.test(statement)) return [{ found: "oke" }] as PostgresQueryResult;
        return Object.assign([] as PostgresQueryResult, { count: 1 });
      },
      async begin(fn) {
        return fn(client);
      },
      async close() {},
    };
    const store = await createPostgresJournalStore({ client });
    expect(
      (await store.sql.exec("UPDATE oke.oke_journal_runs SET status = 'running'")).changes,
    ).toBe(1);
    await store.close();
  });
});
