/**
 * Coordination state under concurrency, on real PostgreSQL with two independent
 * OKModel clients on one database (two instances of one app): the journal's run
 * leases and fencing, idempotency claims, cron leases, and the signal queue.
 * Skipped without `OKE_TEST_POSTGRES_URL`; PGlite has one connection, so races
 * are proven here only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { SignalDecl } from "../elements/signal/declare.ts";
import { signal } from "../elements/signal/declare.ts";
import { clock } from "../elements/clock/declare.ts";
import { createClockRuntime } from "../elements/clock/runtime.ts";
import { OkeError } from "../kernel/errors.ts";
import type { JournalRun } from "../kernel/journal.ts";
import {
  OKE_TEST_POSTGRES_URL,
  okeModelVariants,
  openOkeSecondClient,
  type OkeTestModel,
} from "../tables/test-helpers.ts";
import { createModelCronStore } from "./clock.ts";
import { engineDb, type EngineDb } from "./db.ts";
import { createModelIdempotencyStore } from "./idempotency.ts";
import { createModelJournalStore } from "./journal.ts";
import { openModelSignal } from "./signals.ts";

const ROUNDS = 20;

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

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "coordination state — two clients, real PostgreSQL",
  () => {
    let first: OkeTestModel;
    let second: ReturnType<typeof openOkeSecondClient>;
    let a: EngineDb;
    let b: EngineDb;

    beforeAll(async () => {
      const variant = okeModelVariants().find((v) => v.name === "postgres")!;
      first = await variant.open();
      second = openOkeSecondClient();
      await second.connected;
      a = engineDb(first.db);
      b = engineDb(second);
    }, 60_000);

    afterAll(async () => {
      await second.close();
      await first.close();
    });

    describe("journal", () => {
      test("two workers claiming one run: exactly one wins, every round", async () => {
        const journalA = createModelJournalStore(a);
        const journalB = createModelJournalStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const id = `claim-${round}`;
          await journalA.put(run(id));
          const [wa, wb] = await Promise.all([
            journalA.acquireLease(id, "A", 1_000, 500),
            journalB.acquireLease(id, "B", 1_000, 500),
          ]);
          expect([wa, wb].filter(Boolean)).toHaveLength(1);
          const row = await journalA.get(id);
          expect(row?.lockedBy).toBe(wa ? "A" : "B");
          expect(row?.leaseExpiresAt).toBe(1_500);
          expect(row?.leaseToken).toBe(1);
        }
      }, 60_000);

      test("two workers draining due sleeps never share a run", async () => {
        const journalA = createModelJournalStore(a);
        const journalB = createModelJournalStore(b);
        const ids = Array.from({ length: 12 }, (_, i) => `sleep-${i}`);
        for (const id of ids) await journalA.put(run(id, { status: "sleeping", wakeAt: 10 }));
        const claimedBy = async (journal: typeof journalA, who: string) => {
          const mine: string[] = [];
          for (;;) {
            const claimed = await journal.claimDueSleep(who, 1_000, 5_000);
            if (!claimed) return mine;
            mine.push(claimed.id);
          }
        };
        const [mineA, mineB] = await Promise.all([
          claimedBy(journalA, "A"),
          claimedBy(journalB, "B"),
        ]);
        expect([...mineA, ...mineB].sort()).toEqual([...ids].sort());
        expect(new Set([...mineA, ...mineB]).size).toBe(ids.length);
      }, 60_000);

      test("a reclaimed run's stale holder is fenced out of every write", async () => {
        const journalA = createModelJournalStore(a);
        const journalB = createModelJournalStore(b);
        await journalA.put(run("fenced"));
        expect(await journalA.acquireLease("fenced", "A", 1_000, 500)).toBe(true);
        const fenceA = { lockedBy: "A", leaseToken: 1, now: 1_100 };
        await journalA.appendEntry(
          "fenced",
          0,
          { kind: "step", name: "one", value: 1, at: 1 },
          fenceA,
        );
        // A's lease lapses; B on the other client reclaims the run and bumps the token.
        expect(await journalB.acquireLease("fenced", "B", 2_000, 500)).toBe(true);
        const fenceB = { lockedBy: "B", leaseToken: 2, now: 2_100 };

        const stale = (work: Promise<unknown>) =>
          expect(work).rejects.toMatchObject({ name: "OkeError" });
        await stale(
          journalA.appendEntry("fenced", 1, { kind: "step", name: "two", value: 2, at: 2 }, fenceA),
        );
        await stale(
          journalA.updateEntry("fenced", 0, { kind: "step", name: "one", value: 9, at: 2 }, fenceA),
        );
        await stale(journalA.put(run("fenced", { status: "completed" }), fenceA));
        expect(await journalA.renewLeaseExpiry("fenced", 9_999, fenceA)).toBe(false);
        // A retried identical append by the old holder is still a no-op, as before.
        await journalA.appendEntry(
          "fenced",
          0,
          { kind: "step", name: "one", value: 1, at: 1 },
          fenceA,
        );

        // The new holder writes freely.
        await journalB.appendEntry(
          "fenced",
          1,
          { kind: "step", name: "two", value: 2, at: 2 },
          fenceB,
        );
        await journalB.put(run("fenced", { status: "completed", lockedBy: "B" }), fenceB);
        const row = await journalA.get("fenced");
        expect(row?.status).toBe("completed");
        expect(row?.entries).toHaveLength(2);
        expect(row?.entries[0]).toMatchObject({ value: 1 });
        // A's release does not clear B's lease.
        await journalA.releaseLease("fenced", "A");
        expect((await journalA.get("fenced"))?.lockedBy).toBe("B");
      }, 60_000);

      test("cas from two clients: the loser sees the lease, not a lost write", async () => {
        const journalA = createModelJournalStore(a);
        const journalB = createModelJournalStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const id = `cas-${round}`;
          await journalA.put(run(id));
          const results = await Promise.all([
            journalA.cas(id, "A", 1_000, 5_000, (r) => ({
              ...r,
              entries: [{ kind: "step", name: "a", value: "A", at: 1 }],
            })),
            journalB.cas(id, "B", 1_000, 5_000, (r) => ({
              ...r,
              entries: [{ kind: "step", name: "b", value: "B", at: 1 }],
            })),
          ]);
          expect(results.filter((r) => r === "ok")).toHaveLength(1);
          const loser = results.find((r) => r !== "ok");
          // The loser read the run while the winner held it uncommitted: it sees the lease, not an error.
          expect(loser).toMatchObject({ lease: true });
          const row = await journalA.get(id);
          expect(row?.entries).toHaveLength(1);
          expect(row?.leaseToken).toBe(1);
        }
      }, 60_000);

      test("an OkeError thrown inside a claim rolls the whole step back", async () => {
        const journal = createModelJournalStore(a);
        await journal.put(run("rollback"));
        await journal.acquireLease("rollback", "A", 1_000, 500);
        await expect(
          journal.cas("rollback", "A", 1_100, 500, (r) => ({
            ...r,
            entries: [{ kind: "step", name: "x", value: 1, at: 1 }],
          })),
        ).resolves.toBe("ok");
        // A bad fence on the entries leaves nothing behind.
        await expect(
          journal.appendEntry(
            "rollback",
            1,
            { kind: "step", name: "y", value: 2, at: 2 },
            { lockedBy: "A", leaseToken: 77, now: 1_100 },
          ),
        ).rejects.toBeInstanceOf(OkeError);
        expect((await journal.get("rollback"))?.entries).toHaveLength(1);
      }, 60_000);
    });

    describe("clock", () => {
      test("two instances racing one cron lease: exactly one wins, every round", async () => {
        const cronsA = createModelCronStore(a);
        const cronsB = createModelCronStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const name = `race-${round}`;
          await cronsA.put({
            name,
            effectiveEvery: "1h",
            timezone: "UTC",
            overridable: false,
            status: "active",
          });
          const [wa, wb] = await Promise.all([
            cronsA.acquireLease(name, "A", 1_000, 500),
            cronsB.acquireLease(name, "B", 1_000, 500),
          ]);
          expect([wa, wb].filter(Boolean)).toHaveLength(1);
          const row = await cronsB.get(name);
          expect(row?.leaderInstanceId).toBe(wa ? "A" : "B");
          expect(row?.leaderLeaseUntil).toBe(1_500);
          // The holder renews; the other stays out until the lease lapses, then takes over.
          expect(await (wa ? cronsA : cronsB).acquireLease(name, wa ? "A" : "B", 1_100, 500)).toBe(
            true,
          );
          expect(await (wa ? cronsB : cronsA).acquireLease(name, wa ? "B" : "A", 1_200, 500)).toBe(
            false,
          );
          expect(await (wa ? cronsB : cronsA).acquireLease(name, wa ? "B" : "A", 1_600, 500)).toBe(
            true,
          );
        }
      }, 60_000);

      test("two runtimes on two clients fire a due tick once", async () => {
        const cronsA = createModelCronStore(a);
        const cronsB = createModelCronStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const name = `fire-${round}`;
          const fires: string[] = [];
          const rtA = createClockRuntime({ instanceId: "A", store: cronsA, leaseMs: 5_000 });
          const rtB = createClockRuntime({ instanceId: "B", store: cronsB, leaseMs: 5_000 });
          for (const [rt, who] of [
            [rtA, "A"],
            [rtB, "B"],
          ] as const) {
            rt.register(clock(name, { every: "1h" }));
            rt.onCron(name, () => {
              fires.push(who);
            });
          }
          const ran = await Promise.all([
            (async () => {
              await rtA.reconcile();
              return rtA.tick();
            })(),
            (async () => {
              await rtB.reconcile();
              return rtB.tick();
            })(),
          ]);
          expect(ran.flatMap((r) => r.ran).filter((n) => n === name)).toHaveLength(1);
          expect(fires).toHaveLength(1);
        }
      }, 60_000);
    });

    describe("idempotency", () => {
      test("two writers claiming one key: exactly one winner, every round", async () => {
        const idemA = createModelIdempotencyStore(a);
        const idemB = createModelIdempotencyStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const scope = { tenant: "", principal: "p", flow: "pay", key: `race-${round}` };
          const input = (token: string) => ({
            scope,
            fingerprint: "f",
            claimToken: token,
            now: 1_000,
            leaseMs: 30_000,
            ttlMs: 60_000,
          });
          const results = await Promise.all([idemA.claim(input("a")), idemB.claim(input("b"))]);
          expect(results.map((r) => r.kind).sort()).toEqual(["claimed", "in_progress"]);
          const winner = results[0]!.kind === "claimed" ? "a" : "b";
          const winnerStore = winner === "a" ? idemA : idemB;
          expect(await winnerStore.complete(scope, winner, { status: 200, body: "ok" })).toBe(true);
          // Either instance replays the stored response afterwards.
          const replays = await Promise.all([idemA.claim(input("a2")), idemB.claim(input("b2"))]);
          expect(replays.map((r) => r.kind)).toEqual(["replay", "replay"]);
        }
      }, 60_000);

      test("two racers reclaiming one crashed holder: one reclaims", async () => {
        const idemA = createModelIdempotencyStore(a);
        const idemB = createModelIdempotencyStore(b);
        for (let round = 0; round < ROUNDS; round++) {
          const scope = { tenant: "", principal: "p", flow: "pay", key: `crash-${round}` };
          const input = (token: string, now: number) => ({
            scope,
            fingerprint: "f",
            claimToken: token,
            now,
            leaseMs: 30_000,
            ttlMs: 600_000,
          });
          await idemA.claim(input("dead", 1_000));
          await idemA.forfeit(scope, "dead");
          const results = await Promise.all([
            idemA.claim(input("a", 5_000)),
            idemB.claim(input("b", 5_000)),
          ]);
          expect(results.filter((r) => r.kind === "reclaimed")).toHaveLength(1);
          expect(results.filter((r) => r.kind === "in_progress")).toHaveLength(1);
        }
      }, 60_000);
    });

    describe("signals", () => {
      const order = signal.once("order-placed", { retries: 2, deadLetter: true, optional: true });
      const news = signal.broadcast("news", { optional: true });
      const signals = new Map<string, SignalDecl>([
        [order.name, order],
        [news.name, news],
      ]);

      /** Wait until `check` holds, or fail with the state it saw. */
      const until = async (check: () => boolean, ms = 5_000): Promise<void> => {
        const deadline = Date.now() + ms;
        while (!check()) {
          if (Date.now() > deadline) throw new Error("condition not met in time");
          await Bun.sleep(20);
        }
      };

      test("two consumers on two clients: every message is delivered exactly once", async () => {
        const busA = await openModelSignal(a, { signals });
        const busB = await openModelSignal(b, { signals });
        try {
          const got: string[] = [];
          await busA.subscribe("order-placed", "a", async (m) => {
            got.push((m.payload as { n: number }).n.toString());
            await Bun.sleep(2);
          });
          await busB.subscribe("order-placed", "b", async (m) => {
            got.push((m.payload as { n: number }).n.toString());
            await Bun.sleep(2);
          });
          const total = 40;
          for (let n = 0; n < total; n++) await busA.emit("order-placed", { n });
          await Promise.all([busA.drain(), busB.drain()]);
          await until(() => got.length >= total);
          await Promise.all([busA.drain(), busB.drain()]);
          expect(got.slice().sort()).toEqual(
            Array.from({ length: total }, (_, n) => n.toString()).sort(),
          );
          expect((await busA.inspect("order-placed"))[0]?.delivered).toBe(total);
        } finally {
          await busA.close();
          await busB.close();
        }
      }, 60_000);

      test("an emit on one instance wakes another without waiting for a poll", async () => {
        // No poll interval: only the `listen` on the notify channel can wake B in time.
        const busA = await openModelSignal(a, { signals });
        const busB = await openModelSignal(b, { signals });
        try {
          const got: unknown[] = [];
          await busB.subscribe("order-placed", "b", async (m) => {
            got.push(m.payload);
          });
          const started = performance.now();
          await busA.emit("order-placed", { n: 1 });
          await until(() => got.length === 1, 3_000);
          expect(performance.now() - started).toBeLessThan(3_000);
          expect(got).toEqual([{ n: 1 }]);
        } finally {
          await busA.close();
          await busB.close();
        }
      }, 30_000);

      test("a broadcast on one instance reaches the subscriber on the other", async () => {
        const busA = await openModelSignal(a, { signals });
        const busB = await openModelSignal(b, { signals });
        try {
          const got: unknown[] = [];
          await busB.subscribe("news", "b", async (m) => {
            got.push(m.payload);
          });
          await busA.emit("news", { id: 7 });
          await until(() => got.length === 1, 3_000);
          expect(got).toEqual([{ id: 7 }]);
        } finally {
          await busA.close();
          await busB.close();
        }
      }, 30_000);

      test("an emit inside the caller's transaction is invisible until it commits", async () => {
        const busA = await openModelSignal(a, { signals });
        const busB = await openModelSignal(b, { signals });
        try {
          const got: unknown[] = [];
          await busB.subscribe("order-placed", "b", async (m) => {
            got.push(m.payload);
          });
          await expect(
            a.tx(async (tx) => {
              await busA.emitInTransaction(tx, "order-placed", { n: 1 });
              throw new Error("rollback");
            }),
          ).rejects.toThrow("rollback");
          await busB.drain();
          expect(got).toEqual([]);

          await a.tx(async (tx) => {
            await busA.emitInTransaction(tx, "order-placed", { n: 2 });
            // Not committed yet: the other instance sees nothing.
            await busB.drain();
            expect(got).toEqual([]);
          });
          await until(() => got.length === 1, 3_000);
          expect(got).toEqual([{ n: 2 }]);
        } finally {
          await busA.close();
          await busB.close();
        }
      }, 30_000);

      test("a bus closed in the same tick it opened leaves nothing running", async () => {
        const failures: unknown[] = [];
        const onRejection = (reason: unknown) => failures.push(reason);
        process.on("unhandledRejection", onRejection);
        try {
          for (let round = 0; round < ROUNDS; round++) {
            const pending = openModelSignal(b, { signals });
            // Closed as soon as it resolves, before the watch's first run can finish.
            const bus = await pending;
            void bus.close();
          }
          await Bun.sleep(300);
          expect(failures).toEqual([]);
          // The client is still good for the next bus.
          const bus = await openModelSignal(b, { signals });
          await bus.subscribe("order-placed", "late", async () => {});
          await bus.emit("order-placed", { n: 0 });
          await bus.drain();
          expect((await bus.inspect("order-placed"))[0]?.delivered).toBeGreaterThan(0);
          await bus.close();
        } finally {
          process.off("unhandledRejection", onRejection);
        }
      }, 60_000);

      test("a client stopped while its signal bus is still starting leaves nothing running", async () => {
        const failures: unknown[] = [];
        const onRejection = (reason: unknown) => failures.push(reason);
        process.on("unhandledRejection", onRejection);
        try {
          for (let round = 0; round < 5; round++) {
            const slow = openOkeSecondClient();
            // The bus starts on a client that has not connected yet, and the
            // client is stopped before it does.
            const opening = openModelSignal(engineDb(slow), { signals }).then(
              (bus) => bus,
              () => undefined,
            );
            await slow.close();
            const settled = await Promise.race([
              opening.then(() => "settled"),
              Bun.sleep(10_000).then(() => "hung"),
            ]);
            expect(settled).toBe("settled");
            const bus = await opening;
            await bus?.close().catch(() => {});
          }
          await Bun.sleep(300);
          expect(failures).toEqual([]);
          // A bus on a healthy client still wakes after those stopped starts.
          const bus = await openModelSignal(b, { signals });
          const got: unknown[] = [];
          await bus.subscribe("order-placed", "after", async (m) => {
            got.push(m.payload);
          });
          const emitter = await openModelSignal(a, { signals });
          await emitter.emit("order-placed", { n: 5 });
          await until(() => got.length === 1, 3_000);
          await emitter.close();
          await bus.close();
        } finally {
          process.off("unhandledRejection", onRejection);
        }
      }, 60_000);
    });
  },
);
