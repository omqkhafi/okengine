/**
 * A statement that waits behind a row lock while another client changes the
 * row: the fenced journal writes and the lease claims decide on the row as it
 * is when the lock lets them through, not as it was when they started.
 *
 * Real PostgreSQL only (two connections): skipped without `OKE_TEST_POSTGRES_URL`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Lock } from "okmodel/pg/lock";

import type { JournalRun } from "../kernel/journal.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  openOkeSecondClient,
  type OkeTestModel,
} from "../tables/test-helpers.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { createModelJournalStore } from "./journal.ts";

const run = (id: string): JournalRun => ({
  id,
  flow: "f",
  input: { id },
  status: "running",
  entries: [],
  createdAt: 1,
  updatedAt: 1,
});
const step = (n: number, value = n) => ({ kind: "step" as const, name: `s${n}`, value, at: n });

/** True while `work` has not settled after `ms`. */
async function stillWaiting(work: Promise<unknown>, ms = 150): Promise<boolean> {
  const settled = Symbol("settled");
  const raced = await Promise.race([
    work.then(
      () => settled,
      () => settled,
    ),
    Bun.sleep(ms).then(() => "waiting"),
  ]);
  return raced === "waiting";
}

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "engine state — statements waiting behind a row lock, real PostgreSQL",
  () => {
    let first: OkeTestModel;
    let second: ReturnType<typeof openOkeSecondClient>;
    let a: EngineDb;
    let b: EngineDb;

    beforeAll(async () => {
      first = await okeModelVariants()
        .find((v) => v.name === "postgres")!
        .open();
      second = openOkeSecondClient();
      await second.connected;
      a = engineDb(first.db);
      b = engineDb(second);
    }, 60_000);

    afterAll(async () => {
      await second.close();
      await first.close();
    });

    /**
     * Lock the run's row on client B, call `during` while it is held (so A's statements queue
     * behind it), then end B's transaction with `after` and return what `during` started.
     */
    async function holdRow<T>(
      runId: string,
      after: (tx: Parameters<Parameters<EngineDb["tx"]>[1]>[0]) => Promise<void>,
      during: () => Promise<T>,
    ): Promise<{ started: T; waited: boolean }> {
      let locked!: () => void;
      const hasLock = new Promise<void>((resolve) => (locked = resolve));
      let release!: () => void;
      const open = new Promise<void>((resolve) => (release = resolve));
      const holder = b.tx(async (tx) => {
        await tx.oke_journal_runs.find({ where: { id: runId }, limit: 1, lock: Lock.update });
        locked();
        await open;
        await after(tx);
      });
      await hasLock;
      const started = during();
      const waited = await stillWaiting(started as Promise<unknown>);
      release();
      await holder;
      return {
        started: await started.then(
          (v) => v,
          (e: unknown) => e as T,
        ),
        waited,
      };
    }

    const takeOver = (id: string) => async (tx: Parameters<Parameters<EngineDb["tx"]>[1]>[0]) => {
      await tx.oke_journal_runs.update({
        where: { id },
        set: { lockedBy: "B", leaseExpiresAt: 3_000, leaseToken: 2 },
      });
    };

    test("fenced writes queued behind a take-over are refused once it commits", async () => {
      const journal = createModelJournalStore(a);
      await journal.put(run("taken"));
      expect(await journal.acquireLease("taken", "A", 1_000, 500)).toBe(true);
      await journal.appendEntry("taken", 0, step(0), { lockedBy: "A", leaseToken: 1, now: 1_100 });
      const fence = { lockedBy: "A", leaseToken: 1, now: 1_100 };

      const writes: Record<string, () => Promise<unknown>> = {
        append: () =>
          journal.appendEntry("taken", 1, step(1), fence).then(
            () => "ok",
            (e: unknown) => (e as Error).name,
          ),
        update: () =>
          journal.updateEntry("taken", 0, step(0, 9), fence).then(
            () => "ok",
            (e: unknown) => (e as Error).name,
          ),
        put: () =>
          journal.put({ ...run("taken"), status: "completed" }, fence).then(
            () => "ok",
            (e: unknown) => (e as Error).name,
          ),
        renew: () => journal.renewLeaseExpiry("taken", 9_999, fence),
      };
      const outcomes: Record<string, unknown> = {};
      for (const [name, call] of Object.entries(writes)) {
        const { started, waited } = await holdRow("taken", takeOver("taken"), call);
        expect(waited).toBe(true); // it really was queued behind B's lock
        outcomes[name] = started;
        // Put the row back to A's lease for the next write.
        await first.db.oke_journal_runs.update({
          where: { id: "taken" },
          set: { lockedBy: "A", leaseExpiresAt: 1_500, leaseToken: 1 },
        });
      }
      expect(outcomes).toEqual({
        append: "OkeError",
        update: "OkeError",
        put: "OkeError",
        renew: false,
      });
      const row = await journal.get("taken");
      expect(row?.entries).toHaveLength(1);
      expect(row?.entries[0]).toMatchObject({ value: 0 });
      expect(row?.status).toBe("running");
    }, 60_000);

    test("fenced writes queued behind a lock that changes nothing go through", async () => {
      const journal = createModelJournalStore(a);
      await journal.put(run("kept"));
      expect(await journal.acquireLease("kept", "A", 1_000, 500)).toBe(true);
      const fence = { lockedBy: "A", leaseToken: 1, now: 1_100 };
      const { started, waited } = await holdRow(
        "kept",
        async () => undefined,
        () =>
          journal.appendEntry("kept", 0, step(0), fence).then(
            () => "ok",
            (e: unknown) => (e as Error).name,
          ),
      );
      expect(waited).toBe(true);
      expect(started).toBe("ok");
      expect((await journal.get("kept"))?.entries).toHaveLength(1);
    }, 60_000);

    test("a lease claim never queues behind a locked row, and wins once it is free", async () => {
      const journal = createModelJournalStore(a);
      await journal.put(run("skip"));
      const { started, waited } = await holdRow(
        "skip",
        async () => undefined,
        () => journal.acquireLease("skip", "A", 1_000, 500),
      );
      expect(waited).toBe(false); // SKIP LOCKED: answered at once
      expect(started).toBe(false);
      expect(await journal.acquireLease("skip", "A", 1_000, 500)).toBe(true);
    }, 60_000);
  },
);
