/**
 * The KV purge policy: an expired row is never visible, a purge runs on the
 * namespace's interval and not before every write, and a purge racing a write
 * of the same key never takes a live row. PGlite always; real PostgreSQL when
 * `OKE_TEST_POSTGRES_URL` is set.
 */
import { describe, expect, test } from "bun:test";
import { open as openBun } from "okmodel/pg/bun";
import { open as openPglite } from "okmodel/pg/pglite";
import { testing } from "okmodel/testing";

import { OKE_TEST_POSTGRES_URL, okeTestSchema } from "../tables/test-helpers.ts";
import { KV_PURGE_INTERVAL_MS } from "./kv.ts";
import { createEngineState } from "./index.ts";
import { counting, type Seen } from "./test-counting.ts";

const variants = [
  { name: "pglite", driver: () => openPglite() },
  ...(OKE_TEST_POSTGRES_URL === undefined
    ? []
    : [{ name: "postgres", driver: () => openBun({ url: OKE_TEST_POSTGRES_URL! }) }]),
];

const deletes = (log: Seen[]) => log.filter((s) => /^\s*DELETE\b/i.test(s.text)).length;

for (const variant of variants) {
  describe(`KV purge policy — ${variant.name}`, () => {
    async function withKv(
      use: (
        kv: Awaited<ReturnType<ReturnType<typeof createEngineState>["kv"]>>,
        ctl: { clock: number; log: Seen[]; state: ReturnType<typeof createEngineState> },
      ) => Promise<void>,
    ) {
      const log: Seen[] = [];
      const model = await testing(okeTestSchema(), {
        driver: counting(await variant.driver(), log) as never,
      });
      const ctl = { clock: 1_000_000, log, state: createEngineState(model.db) };
      try {
        const kv = await ctl.state.kv("ns", () => ctl.clock);
        await use(kv, ctl);
      } finally {
        await model.close();
      }
    }

    test("an expired key is invisible without any purge having run", async () => {
      await withKv(async (kv, ctl) => {
        await kv.set("k", "v", "1s");
        expect(await kv.get("k")).toBe("v");
        ctl.clock += 1_001;
        // No set, no purgeExpired: the row is still in the table, and no read shows it.
        expect(await kv.get("k")).toBeUndefined();
        expect(await kv.ttlMs("k")).toBeNull();
        expect(await kv.list()).toEqual([]);
      });
    });

    test("a set over an expired key replaces it, whatever the purge did", async () => {
      await withKv(async (kv, ctl) => {
        await kv.set("k", "old", "1s");
        ctl.clock += 1_001;
        await kv.set("k", "new"); // past the interval: purges, then upserts
        expect(await kv.get("k")).toBe("new");
        expect(await kv.ttlMs("k")).toBeNull();
        // And inside the interval, where nothing purges: the upsert still wins over the expired row.
        await kv.set("j", "old", "1s");
        ctl.clock += 1_001;
        await kv.set("other", 1); // purges
        await kv.set("j2", 1, "1s");
        ctl.clock += 100; // inside the interval after that purge
        ctl.log.length = 0;
        await kv.set("j", "new");
        expect(deletes(ctl.log)).toBe(0);
        expect(await kv.get("j")).toBe("new");
      });
    });

    test("sets send one purge per interval, not one per write", async () => {
      await withKv(async (kv, ctl) => {
        ctl.log.length = 0;
        for (let i = 0; i < 50; i++) {
          ctl.clock += 10; // 500 ms in all: inside one interval
          await kv.set(`k${i}`, i);
        }
        expect(deletes(ctl.log)).toBe(0);
        ctl.clock += KV_PURGE_INTERVAL_MS;
        await kv.set("tick", 1);
        expect(deletes(ctl.log)).toBe(1);
        ctl.log.length = 0;
        for (let i = 0; i < 50; i++) await kv.set(`m${i}`, i); // the clock has not moved
        expect(deletes(ctl.log)).toBe(0);
      });
    });

    test("concurrent sets after the interval trigger a single purge", async () => {
      await withKv(async (kv, ctl) => {
        ctl.clock += KV_PURGE_INTERVAL_MS * 2;
        ctl.log.length = 0;
        await Promise.all(Array.from({ length: 20 }, (_, i) => kv.set(`c${i}`, i)));
        expect(deletes(ctl.log)).toBe(1);
        expect(await kv.list("c")).toHaveLength(20);
      });
    });

    test("a purge racing a set of the same key leaves the live value", async () => {
      await withKv(async (kv, ctl) => {
        for (let round = 0; round < 10; round++) {
          const key = `p${round}`;
          await kv.set(key, "old", "1s");
          ctl.clock += 2_000;
          const [purged] = await Promise.all([kv.purgeExpired!(), kv.set(key, "fresh", "1h")]);
          expect(purged).toBeGreaterThanOrEqual(0);
          expect(await kv.get(key)).toBe("fresh");
          expect(await kv.ttlMs(key)).toBe(3_600_000);
        }
      });
    });
  });
}
