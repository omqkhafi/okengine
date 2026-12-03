/**
 * Postgres CronStore — behaviour on every implementation (the SQL driver over
 * its fake; the OKModel store on PGlite and, with `OKE_TEST_POSTGRES_URL`, on
 * real PostgreSQL) + live multi-process chaos on both real-database stores.
 *
 * Live suite: set `OKE_TEST_POSTGRES_URL` (or `OKE_TEST_POSTGRES=1` + `DATABASE_URL`).
 * Without a live Postgres the chaos describe skips visibly. The racing cases run
 * where there is more than one connection; PGlite has one.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gte } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { testing } from "okmodel/testing";

import { clock } from "../elements/clock/declare.ts";
import type { CronStore } from "../elements/clock/reconcile.ts";
import { createClockRuntime } from "../elements/clock/runtime.ts";
import { createModelCronStore } from "../engine-state/clock.ts";
import { engineDb } from "../engine-state/db.ts";
import { okeModelVariants, okeTestSchema } from "../tables/test-helpers.ts";
import { createPostgresCronFake, createPostgresCronStore } from "./clock-postgres.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";

const childPath = join(import.meta.dir, "../elements/clock/chaos-child.ts");

/** This file's own database; the suites below skip without a server. */
const LIVE_URL = (await isolatedPostgres())?.url;

/** One implementation the behaviour suite runs against. */
interface CronVariant {
  readonly name: string;
  /** More than one connection: racing claims are real. */
  readonly concurrent: boolean;
  open(): Promise<{
    readonly store: () => CronStore;
    /** Forget every schedule, as a fresh database would. */
    reset(): Promise<void>;
    close(): Promise<void>;
  }>;
}

const cronVariants: readonly CronVariant[] = [
  {
    name: "sql driver (fake)",
    concurrent: true,
    async open() {
      let current = await createPostgresCronStore({ sql: createPostgresCronFake() });
      return {
        store: () => current,
        reset: async () => {
          current = await createPostgresCronStore({ sql: createPostgresCronFake() });
        },
        close: () => current.close(),
      };
    },
  },
  ...okeModelVariants().map((variant): CronVariant => ({
    name: `okmodel (${variant.name})`,
    concurrent: variant.name === "postgres",
    async open() {
      const harness = await variant.open();
      const db = engineDb(harness.db);
      const store = createModelCronStore(db);
      return {
        store: () => store,
        reset: async () => {
          await db.oke_crons.delete({ where: { name: gte("") } });
        },
        close: () => harness.close(),
      };
    },
  })),
];

for (const variant of cronVariants) {
  describe(`CronStore — ${variant.name}`, () => {
    let opened: Awaited<ReturnType<CronVariant["open"]>>;
    beforeAll(async () => {
      opened = await variant.open();
    }, 60_000);
    afterAll(async () => {
      await opened.close();
    });
    beforeEach(async () => {
      await opened.reset();
    });
    const racing = test.skipIf(!variant.concurrent);

    test("put / get / list round-trip", async () => {
      const store = opened.store();
      await store.put({
        name: "job",
        effectiveEvery: "1h",
        timezone: "UTC",
        overridable: false,
        status: "active",
      });
      const row = await store.get("job");
      expect(row?.name).toBe("job");
      expect(row?.effectiveEvery).toBe("1h");
      expect(await store.list()).toHaveLength(1);
    });

    racing("acquireLease: exactly one of two racing claimants wins", async () => {
      const store = opened.store();
      await store.put({
        name: "race",
        effectiveEvery: "1h",
        timezone: "UTC",
        overridable: false,
        status: "active",
      });

      const now = 1_000;
      const leaseMs = 500;
      // Overlap transactions: start both begins concurrently via fake's
      // sequential begin — second joins only when nested; here we race
      // two top-level acquires after seeding.
      const a = store.acquireLease("race", "a", now, leaseMs);
      const b = store.acquireLease("race", "b", now, leaseMs);
      const [wa, wb] = await Promise.all([a, b]);
      expect([wa, wb].filter(Boolean)).toHaveLength(1);

      const row = await store.get("race");
      expect(row?.leaderInstanceId).toBe(wa ? "a" : "b");
      expect(row?.leaderLeaseUntil).toBe(now + leaseMs);
    });

    test("acquireLease: expired lease is reclaimed lazily (no sweeper)", async () => {
      const store = opened.store();
      await store.put({
        name: "reclaim",
        effectiveEvery: "1h",
        timezone: "UTC",
        overridable: false,
        status: "active",
        leaderInstanceId: "dead",
        leaderLeaseUntil: 100,
      });

      expect(await store.acquireLease("reclaim", "survivor", 100, 50)).toBe(true);
      const row = await store.get("reclaim");
      expect(row?.leaderInstanceId).toBe("survivor");
      expect(row?.leaderLeaseUntil).toBe(150);
    });

    test("acquireLease: live lease blocks other instance", async () => {
      const store = opened.store();
      await store.put({
        name: "held",
        effectiveEvery: "1h",
        timezone: "UTC",
        overridable: false,
        status: "active",
      });
      expect(await store.acquireLease("held", "leader", 0, 1_000)).toBe(true);
      expect(await store.acquireLease("held", "other", 100, 1_000)).toBe(false);
      // Same holder may renew.
      expect(await store.acquireLease("held", "leader", 100, 1_000)).toBe(true);
    });

    racing("runtime: two instances fire a due tick once", async () => {
      const store = opened.store();
      const fires: string[] = [];
      const a = createClockRuntime({ instanceId: "a", store, leaseMs: 200 });
      const b = createClockRuntime({ instanceId: "b", store, leaseMs: 200 });
      a.register(clock("once", { every: "1h" }));
      b.register(clock("once", { every: "1h" }));
      a.onCron("once", () => {
        fires.push("a");
      });
      b.onCron("once", () => {
        fires.push("b");
      });
      const [ra, rb] = await Promise.all([
        (async () => {
          await a.reconcile();
          return a.tick();
        })(),
        (async () => {
          await b.reconcile();
          return b.tick();
        })(),
      ]);
      expect([...ra.ran, ...rb.ran].filter((n) => n === "once")).toHaveLength(1);
      expect(fires).toHaveLength(1);
    });

    test("update is a read-modify-write: it sees the stored row and keeps the lease", async () => {
      const store = opened.store();
      await store.update("rmw", (prev) => {
        expect(prev).toBeUndefined();
        return {
          name: "rmw",
          effectiveEvery: "1h",
          timezone: "UTC",
          overridable: false,
          status: "active",
        };
      });
      expect(await store.acquireLease("rmw", "leader", 1_000, 500)).toBe(true);
      await store.update("rmw", (prev) => ({ ...prev!, status: "orphaned", nextRunAt: 9_000 }));
      const row = await store.get("rmw");
      expect(row).toMatchObject({
        status: "orphaned",
        nextRunAt: 9_000,
        leaderInstanceId: "leader",
        leaderLeaseUntil: 1_500,
      });
    });

    test("every field of a schedule round-trips", async () => {
      const store = opened.store();
      const full = {
        name: "full",
        declaredCron: "0 9 * * *",
        declaredEvery: "1h",
        overrideCron: "0 10 * * *",
        overrideEvery: "2h",
        effectiveCron: "0 10 * * *",
        effectiveEvery: "2h",
        timezone: "Asia/Riyadh",
        overridable: true,
        status: "active" as const,
        leaderInstanceId: "inst",
        leaderLeaseUntil: 1_700_000_000_000,
        lastRunAt: 1_700_000_000_001,
        nextRunAt: 1_700_000_000_002,
        dstAmbiguity: {
          kind: "gap" as const,
          reason: "skipped hour",
          on: "2027-03-28",
          localTime: "02:30",
        },
      };
      await store.put(full as never);
      expect(await store.get("full")).toEqual(full as never);
      await store.put({ ...full, overrideCron: undefined, dstAmbiguity: undefined } as never);
      const cleared = await store.get("full");
      expect(cleared?.overrideCron).toBeUndefined();
      expect(cleared?.dstAmbiguity).toBeUndefined();
    });
  });
}

/** A real-database cron store the chaos children open in their own processes. */
const chaosVariants = [
  {
    name: "sql driver",
    tickMode: "tick-loop-pg",
    holdMode: "hold-lease-pg",
    /** Create the table the way 0.24.1 did; returns the cleanup, which drops it again. */
    async prepare(url: string) {
      const store = await createPostgresCronStore({ url });
      await store.sql.exec(`DELETE FROM oke_crons WHERE name = ?`, ["chaos-job"]);
      await store.close();
      return async () => {
        const cleanup = await createPostgresCronStore({ url });
        await cleanup.sql.exec(`DROP TABLE IF EXISTS oke_crons`);
        await cleanup.close();
      };
    },
  },
  {
    name: "okmodel",
    tickMode: "tick-loop-okm",
    holdMode: "hold-lease-okm",
    /** The children connect to `url` (the file's own database), so the tables go there. */
    async prepare(url: string) {
      const harness = await testing(okeTestSchema(), { driver: openBun({ url }) });
      return () => harness.close();
    },
  },
] as const;

for (const variant of chaosVariants) {
  describe.skipIf(!LIVE_URL)(`chaos — ${variant.name} CronStore multi-process`, () => {
    test("two OS processes fire exactly once (no shared filesystem)", async () => {
      const url = LIVE_URL!;
      const dir = await mkdtemp(join(tmpdir(), "oke-clock-pg-leader-"));
      const fireLogPath = join(dir, "fires.jsonl");
      const leaseMs = 200;
      // Isolate this run from prior leftovers.
      const cleanup = await variant.prepare(url);

      try {
        const a = Bun.spawn({
          cmd: [
            "bun",
            childPath,
            variant.tickMode,
            url,
            "inst-a",
            fireLogPath,
            String(leaseMs),
            "1h",
          ],
          stdout: "pipe",
          stderr: "pipe",
        });
        const b = Bun.spawn({
          cmd: [
            "bun",
            childPath,
            variant.tickMode,
            url,
            "inst-b",
            fireLogPath,
            String(leaseMs),
            "1h",
          ],
          stdout: "pipe",
          stderr: "pipe",
        });

        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          if (await Bun.file(fireLogPath).exists()) {
            const text = await Bun.file(fireLogPath).text();
            if (text.trim().split("\n").filter(Boolean).length >= 1) break;
          }
          await Bun.sleep(20);
        }
        a.kill(9);
        b.kill(9);
        await Promise.all([a.exited, b.exited]);

        expect(await Bun.file(fireLogPath).exists()).toBe(true);
        const lines = (await Bun.file(fireLogPath).text()).trim().split("\n").filter(Boolean);
        expect(lines).toHaveLength(1);
        const fire = JSON.parse(lines[0]!) as { instanceId: string };
        expect(["inst-a", "inst-b"]).toContain(fire.instanceId);
      } finally {
        await rm(dir, { recursive: true, force: true });
        await cleanup();
      }
    });

    test("SIGKILL leader mid-lease: survivor takes over; report real latency", async () => {
      const url = LIVE_URL!;
      const dir = await mkdtemp(join(tmpdir(), "oke-clock-pg-takeover-"));
      const markerPath = join(dir, "held.json");
      const fireLogPath = join(dir, "fires.jsonl");
      const leaseMs = 120;
      const tickSlackMs = 400;

      const cleanup = await variant.prepare(url);

      async function waitForFile(path: string, timeoutMs = 15_000): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await Bun.file(path).exists()) return true;
          await Bun.sleep(10);
        }
        return false;
      }

      try {
        const leader = Bun.spawn({
          cmd: ["bun", childPath, variant.holdMode, url, "leader", markerPath, String(leaseMs)],
          stdout: "pipe",
          stderr: "pipe",
        });

        expect(await waitForFile(markerPath)).toBe(true);
        const held = (await Bun.file(markerPath).json()) as {
          leaderLeaseUntil?: number;
          heldAt: number;
        };

        const killAt = Date.now();
        leader.kill(9);
        await leader.exited;

        const survivor = Bun.spawn({
          cmd: [
            "bun",
            childPath,
            variant.tickMode,
            url,
            "survivor",
            fireLogPath,
            String(leaseMs),
            "50ms",
          ],
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await survivor.exited).toBe(0);

        expect(await Bun.file(fireLogPath).exists()).toBe(true);
        const lines = (await Bun.file(fireLogPath).text()).trim().split("\n").filter(Boolean);
        expect(lines).toHaveLength(1);
        const fire = JSON.parse(lines[0]!) as { instanceId: string; firedAt: number };
        expect(fire.instanceId).toBe("survivor");

        const takeoverMs = fire.firedAt - killAt;
        const leaseRemainingAtKill = Math.max(
          0,
          (held.leaderLeaseUntil ?? killAt + leaseMs) - killAt,
        );
        expect(takeoverMs).toBeGreaterThanOrEqual(Math.max(0, leaseRemainingAtKill - 40));
        expect(takeoverMs).toBeLessThanOrEqual(leaseMs + tickSlackMs);

        console.log(
          `[clock postgres takeover] measured=${takeoverMs}ms leaseMs=${leaseMs} leaseRemainingAtKill=${leaseRemainingAtKill}ms`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
        await cleanup();
      }
    });
  });
}

// Visible skip reason when the live gate is off (describe.skipIf hides the body).
if (!LIVE_URL) {
  console.log(
    "skip: postgres CronStore chaos (set OKE_TEST_POSTGRES_URL or OKE_TEST_POSTGRES=1 + DATABASE_URL)",
  );
}
