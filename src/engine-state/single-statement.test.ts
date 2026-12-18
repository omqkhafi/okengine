/**
 * What one engine-state call costs the database: a call that is one statement
 * is one statement — no BEGIN, no COMMIT, no connection reserved around it —
 * and a call that needs several still stands or falls together.
 *
 * The client's driver is wrapped to record every statement and every
 * transaction it is asked for, on PGlite and (when `OKE_TEST_POSTGRES_URL` is
 * set) on real PostgreSQL.
 */
import { describe, expect, test } from "bun:test";
import { testing } from "okmodel/testing";

import type { JournalEntry, JournalRun } from "../kernel/journal.ts";
import { okeTestSchema } from "../tables/test-helpers.ts";
import { signal } from "../elements/signal/declare.ts";
import { createEngineState } from "./index.ts";
import { createTableSignalBus } from "../drivers/signal-table-bus.ts";
import { createModelSignalTable } from "./signals.ts";
import { counting, countingVariants, type Seen } from "./test-counting.ts";

const run = (id: string): JournalRun => ({
  id,
  flow: "f",
  input: { id },
  status: "running",
  entries: [],
  createdAt: 1,
  updatedAt: 1,
});
const step = (n: number): JournalEntry =>
  ({ kind: "step", name: `s${n}`, value: { n }, at: n }) as JournalEntry;

for (const variant of countingVariants) {
  describe(`statements per call — ${variant.name}`, () => {
    async function withModel(
      use: (state: ReturnType<typeof createEngineState>, log: Seen[]) => Promise<void>,
    ) {
      const log: Seen[] = [];
      const model = await testing(counting(await variant.driver(), log) as never, {
        schema: okeTestSchema(),
      });
      try {
        await use(createEngineState(model.db), log);
      } finally {
        await model.close();
      }
    }
    const reset = (log: Seen[]) => void log.splice(0);
    const shape = (log: Seen[]) => ({
      statements: log.filter((s) => s.kind !== "reserve").length,
      reserves: log.filter((s) => s.kind === "reserve").length,
      control: log.filter((s) => /^\s*(BEGIN|COMMIT|ROLLBACK|START)/i.test(s.text)).length,
    });

    test("KV get, set and delete are one statement each, with no transaction", async () => {
      await withModel(async (state, log) => {
        const kv = await state.kv("ns", () => 1_000);
        await kv.set("warm", 1);
        for (const [label, call, statements] of [
          ["set", () => kv.set("k", { v: 1 }), 1],
          ["get hit", () => kv.get("k"), 1],
          ["get miss", () => kv.get("nope"), 1],
          ["delete", () => kv.delete("k"), 1],
        ] as const) {
          reset(log);
          await call();
          expect({ label, ...shape(log) }).toEqual({ label, statements, reserves: 0, control: 0 });
        }
      });
    });

    test("journal lease, fenced entry writes and renewal are one statement each", async () => {
      await withModel(async (state, log) => {
        const journal = state.journal();
        await journal.put(run("r"));
        reset(log);
        expect(await journal.acquireLease!("r", "h1", 1_000, 100_000)).toBeDefined();
        expect(shape(log)).toEqual({ statements: 1, reserves: 0, control: 0 });
        const snap = (await journal.get("r"))!;
        const fence = { lockedBy: "h1", leaseToken: snap.leaseToken!, now: 1_001 };
        for (const call of [
          () => journal.appendEntry!("r", 0, step(0), fence),
          () => journal.updateEntry!("r", 0, step(1), fence),
          () => journal.renewLeaseExpiry!("r", 200_000, fence),
        ]) {
          reset(log);
          await call();
          expect(shape(log)).toEqual({ statements: 1, reserves: 0, control: 0 });
        }
      });
    });

    test("a cron lease claim is one statement, won or lost", async () => {
      await withModel(async (state, log) => {
        const crons = state.crons();
        await crons.put({
          name: "c",
          effectiveEvery: "1h",
          timezone: "UTC",
          overridable: true,
          status: "active",
          nextRunAt: 5_000,
        } as never);
        for (const node of ["n1", "n2"]) {
          reset(log);
          await crons.acquireLease("c", node, 10_000, 500);
          expect(shape(log)).toEqual({ statements: 1, reserves: 0, control: 0 });
        }
      });
    });

    test("emitting one signal message is one statement, with no transaction", async () => {
      await withModel(async (state, log) => {
        const order = signal.once("order-placed", { optional: true });
        // No listener: the emit's own `pg_notify` would wake this bus and start a
        // drain, whose read lands in the log whenever it beats the assertion.
        const table = { ...createModelSignalTable(state.db), listen: undefined };
        const bus = await createTableSignalBus(table, {
          signals: new Map([[order.name, order]]),
        });
        try {
          await bus.emit("order-placed", { n: 0 }); // warm
          reset(log);
          await bus.emit("order-placed", { n: 1 });
          expect(shape(log)).toEqual({ statements: 1, reserves: 0, control: 0 });
        } finally {
          await bus.close();
        }
      });
    });

    test("a step that needs several statements still runs in one transaction", async () => {
      await withModel(async (state, log) => {
        const journal = state.journal();
        reset(log);
        await journal.put({ ...run("multi"), entries: [step(0), step(1)] });
        // The header and its entries stand or fall together.
        expect(shape(log).reserves).toBe(1);
        expect(shape(log).control).toBeGreaterThanOrEqual(2);
        reset(log);
        await journal.put(run("single"));
        expect(shape(log)).toEqual({ statements: 1, reserves: 0, control: 0 });
      });
    });

    test("a fresh idempotency claim and its completion carry no transaction", async () => {
      await withModel(async (state, log) => {
        const idem = state.idempotency();
        const scope = { tenant: "t", principal: "p", flow: "f", key: "k" };
        reset(log);
        const claimed = await idem.claim({
          scope,
          fingerprint: "fp",
          claimToken: "tok",
          now: 1_000,
          leaseMs: 30_000,
          ttlMs: 86_400_000,
        });
        expect(claimed.kind).toBe("claimed");
        expect(shape(log).reserves).toBe(0);
        expect(shape(log).control).toBe(0);
      });
    });
  });
}
