/**
 * What each engine-state transaction does when its `COMMIT` ends as OKModel's
 * `outcome_unknown` (the connection was lost after `COMMIT` was sent, so the
 * transaction may or may not have landed).
 *
 * The client's `tx()` is wrapped to end the way a lost commit does, in both
 * ways it can: the work committed and the answer was lost, or nothing committed.
 * Two paths would double-apply or lose an effect if that error were treated as
 * "failed" and are fixed — the signal commit and the journal `cas`. The others
 * are idempotent, or only delay, and these tests pin that so a later change to
 * them shows up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { OkmError } from "okmodel";

import type { NewSignalMessage } from "../drivers/signal-table-bus.ts";
import { signal } from "../elements/signal.ts";
import type { CronRow } from "../elements/clock/reconcile.ts";
import type { JournalEntry, JournalRun } from "../kernel/journal.ts";
import { okeModelVariants, type OkeTestModel } from "../tables/test-helpers.ts";
import { createModelCronStore } from "./clock.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { createModelJournalStore } from "./journal.ts";
import { createModelSignalTable, openModelSignal } from "./signals.ts";

const lostCommit = () =>
  new OkmError("OKM1401", "The commit was sent and its result never arrived.", {
    kind: "outcome_unknown",
  });

/**
 * The client with every `tx()` ending as a lost commit.
 *
 * @param db - The engine client
 * @param landed - Whether the transaction committed before the answer was lost
 * @param lose - How many calls end that way; later ones go through
 */
function losingCommits(db: EngineDb, landed: boolean, lose = Infinity): EngineDb {
  let calls = 0;
  return new Proxy(db, {
    get(target, key) {
      if (key === "tx") {
        return async (...args: unknown[]) => {
          if (++calls > lose) {
            return (target.tx as (...rest: unknown[]) => Promise<unknown>)(...args);
          }
          if (landed) await (target.tx as (...rest: unknown[]) => Promise<unknown>)(...args);
          throw lostCommit();
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as () => unknown).bind(target) : value;
    },
  });
}

const run = (id: string, patch: Partial<JournalRun> = {}): JournalRun => ({
  id,
  flow: "charge",
  input: undefined,
  status: "running",
  entries: [],
  createdAt: 1,
  updatedAt: 1,
  ...patch,
});
const step = (n: number): JournalEntry =>
  ({ kind: "step", name: `s${n}`, value: { n }, at: n }) as JournalEntry;
const message = (id: string): NewSignalMessage => ({
  id,
  signal: "orders.placed",
  payload: "{}",
  orderingKey: null,
  delivery: "once",
  createdAt: 1,
  availableAt: 1,
  parentRunId: null,
  origin: null,
});
const cronRow = (name: string, patch: Partial<CronRow> = {}): CronRow =>
  ({
    name,
    declaredCron: "* * * * *",
    effectiveCron: "* * * * *",
    timezone: "UTC",
    overridable: false,
    status: "active",
    ...patch,
  }) as CronRow;

const unknown = { kind: "outcome_unknown" };

for (const variant of okeModelVariants()) {
  describe(`outcome_unknown — ${variant.name}`, () => {
    let model: OkeTestModel | undefined;
    afterEach(async () => {
      await model?.close();
      model = undefined;
    });
    async function open() {
      model = await variant.open();
      return engineDb(model.db);
    }

    describe("signal commit (fixed: a re-emit would deliver a `once` message twice)", () => {
      test("a commit that landed is a commit: no error, one row", async () => {
        const db = await open();
        const table = createModelSignalTable(losingCommits(db, true, 1));
        await table.commit(new Map([["k", '"v"']]), [message("m1"), message("m2")]);
        expect(
          (await db.oke_signal_messages.find({ where: {}, limit: 10 })).map((m) => m.id).sort(),
        ).toEqual(["m1", "m2"]);
        expect(await db.oke_signal_writes.one({ where: { key: "k" } })).not.toBeNull();
      });

      test("a commit with writes only that landed is a commit", async () => {
        const db = await open();
        await createModelSignalTable(losingCommits(db, true, 1)).commit(new Map([["w", "1"]]), []);
        expect(await db.oke_signal_writes.one({ where: { key: "w" } })).not.toBeNull();
      });

      test("a commit that did not land still fails, and stores nothing", async () => {
        const db = await open();
        const table = createModelSignalTable(losingCommits(db, false));
        await expect(
          table.commit(new Map([["k", '"v"']]), [message("m1"), message("m2")]),
        ).rejects.toMatchObject(unknown);
        expect(await db.oke_signal_messages.find({ where: {}, limit: 10 })).toHaveLength(0);
        expect(await db.oke_signal_writes.one({ where: { key: "k" } })).toBeNull();
      });

      test("a commit that did not land is sent once more, and lands once", async () => {
        const db = await open();
        const table = createModelSignalTable(losingCommits(db, false, 1));
        await table.commit(new Map([["k", '"v"']]), [message("m1"), message("m2")]);
        expect(await db.oke_signal_messages.count()).toBe(2);
        expect(await db.oke_signal_writes.one({ where: { key: "k" } })).not.toBeNull();
      });

      test("a lost COMMIT and a failed resend: outcome unknown, and resending delivers once", async () => {
        const db = await open();
        const signals = new Map([["orders.placed", signal.once("orders.placed")]]);
        const lossy = losingCommits(db, true, 1);
        let sends = 0;
        const failingResend = new Proxy(lossy, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            if (key !== "tx") return value;
            return async (...args: unknown[]) => {
              if (++sends === 2) throw new Error("connection refused");
              return (value as (...rest: unknown[]) => Promise<unknown>)(...args);
            };
          },
        });
        const table = createModelSignalTable(failingResend);
        const writes = new Map([["k", '"v"']]);
        const messages = [message("m1")];
        await expect(table.commit(writes, messages)).rejects.toMatchObject(unknown);

        await table.commit(writes, messages);
        expect(await db.oke_signal_messages.count()).toBe(1);

        const bus = await openModelSignal(db, { signals });
        let delivered = 0;
        await bus.subscribe("orders.placed", "worker", async () => {
          delivered += 1;
        });
        await bus.drain();
        await bus.close();
        expect(delivered).toBe(1);
      });

      test("an ordinary failure is not looked up: it reaches the caller", async () => {
        const db = await open();
        const table = createModelSignalTable(db);
        await table.commit(new Map([["k", "1"]]), [message("m1"), message("m2")]);
        await expect(
          table.commit(new Map([["k", "2"]]), [message("m3")]),
        ).rejects.not.toMatchObject(unknown);
        expect(await db.oke_signal_messages.one({ where: { id: "m3" } })).toBeNull();
      });
    });

    describe("journal cas (fixed: a decision review would keep its answer and lose its labels)", () => {
      test("a take-over that landed is returned as taken", async () => {
        const db = await open();
        await createModelJournalStore(db).put(run("r1"));
        const result = await createModelJournalStore(losingCommits(db, true)).cas!(
          "r1",
          "holder",
          1_000,
          500,
          (current) => ({ ...current, updatedAt: 9 }),
        );
        expect(result).toBe("ok");
        const stored = await createModelJournalStore(db).get("r1");
        expect(stored).toMatchObject({ lockedBy: "holder", leaseExpiresAt: 1_500, updatedAt: 9 });
      });

      test("a take-over that did not land still fails, and the run is as it was", async () => {
        const db = await open();
        const store = createModelJournalStore(db);
        await store.put(run("r1"));
        await expect(
          createModelJournalStore(losingCommits(db, false)).cas!(
            "r1",
            "holder",
            1_000,
            500,
            (c) => c,
          ),
        ).rejects.toMatchObject(unknown);
        expect((await store.get("r1"))?.lockedBy).toBeUndefined();
      });

      test("a run another instance holds is not reported as taken", async () => {
        const db = await open();
        const store = createModelJournalStore(db);
        await store.put(run("r1"));
        expect(await store.acquireLease!("r1", "other", 1_000, 10_000)).toBe(true);
        await expect(
          createModelJournalStore(losingCommits(db, true)).cas!(
            "r1",
            "holder",
            1_001,
            500,
            (c) => c,
          ),
        ).rejects.toMatchObject(unknown);
        expect((await store.get("r1"))?.lockedBy).toBe("other");
      });
    });

    describe("paths that are safe when treated as failed (audit, for PR 5)", () => {
      test("put with entries: the retry lands once, no entry twice", async () => {
        const db = await open();
        const lossy = createModelJournalStore(losingCommits(db, true));
        const withEntries = run("r1", { entries: [step(0), step(1), step(2)] });
        await expect(lossy.put(withEntries)).rejects.toMatchObject(unknown);
        const store = createModelJournalStore(db);
        await store.put(withEntries);
        expect((await store.get("r1"))?.entries).toHaveLength(3);
      });

      test("claimDueSleep: a due run whose claim landed is delayed by its lease, not lost", async () => {
        const db = await open();
        const store = createModelJournalStore(db);
        await store.put(run("r1", { status: "sleeping", wakeAt: 100 }));
        await expect(
          createModelJournalStore(losingCommits(db, true)).claimDueSleep!(
            "scheduler-a",
            1_000,
            500,
          ),
        ).rejects.toMatchObject(unknown);
        // Held while the lease lives, so no second scheduler runs it twice...
        expect(await store.claimDueSleep!("scheduler-b", 1_200, 500)).toBeUndefined();
        // ...and claimable again once it has lapsed.
        expect((await store.claimDueSleep!("scheduler-b", 1_501, 500))?.id).toBe("r1");
      });

      test("cron update: the same update after a landed one leaves the same row", async () => {
        const db = await open();
        const update = (prev: CronRow | undefined) =>
          cronRow("nightly", { ...prev, effectiveCron: "0 3 * * *" });
        await expect(
          createModelCronStore(losingCommits(db, true)).update("nightly", update),
        ).rejects.toMatchObject(unknown);
        const store = createModelCronStore(db);
        await store.update("nightly", update);
        expect(await store.list()).toHaveLength(1);
        expect((await store.get("nightly"))?.effectiveCron).toBe("0 3 * * *");
      });
    });
  });
}
