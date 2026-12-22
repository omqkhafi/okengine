/**
 * Postgres broadcast/live fan-out: shared table, per-instance cursor.
 */

import { describe, expect, test } from "bun:test";
import { signal } from "../elements/signal.ts";
import type { SignalDecl } from "../elements/signal/declare.ts";
import { createTableSignalBus, type SignalTable } from "../drivers/signal-table-bus.ts";
import type { EngineTx } from "./db.ts";
import { createModelSignalTable } from "./signals.ts";
import { signalVariants } from "./signals-test-helpers.ts";

for (const variant of signalVariants()) {
  describe(`broadcast and live fan-out · ${variant.name}`, () => {
    test("a broadcast and a live message on A reach B", async () => {
      const harness = await variant.open();
      try {
        const news = signal.broadcast("news");
        const feed = signal.live("feed", { optional: true });
        const signals = new Map<string, SignalDecl>([
          [news.name, news],
          [feed.name, feed],
        ]);
        const a = await harness.open({ signals });
        const b = await harness.open({ signals });
        const got: string[] = [];
        await a.subscribe("news", "a", async () => {
          got.push("a");
        });
        await b.subscribe("news", "b", async () => {
          got.push("b");
        });

        const iterA = a.live("feed")[Symbol.asyncIterator]();
        const iterB = b.live("feed")[Symbol.asyncIterator]();
        const nextA = iterA.next();
        const nextB = iterB.next();
        await Bun.sleep(10);

        await a.emit("news", { id: "1" });
        await a.emit("feed", { n: 1 });
        await a.drain();
        await b.drain();

        expect(got.slice().sort()).toEqual(["a", "b"]);
        const [liveA, liveB] = await Promise.all([nextA, nextB]);
        expect(liveA.value?.payload).toEqual({ n: 1 });
        expect(liveB.value?.payload).toEqual({ n: 1 });
        await iterA.return?.();
        await iterB.return?.();
      } finally {
        await harness.close();
      }
    });

    test("cursor starts at head so a row written before boot is not delivered", async () => {
      const harness = await variant.open();
      try {
        const news = signal.broadcast("news", { optional: true });
        const signals = new Map<string, SignalDecl>([[news.name, news]]);
        const writer = await harness.open({ signals, lagMs: 30_000 });
        await writer.emit("news", { n: 1 });
        await writer.close();

        const reader = await harness.open({ signals, lagMs: 30_000 });
        const got: unknown[] = [];
        await reader.subscribe("news", "b", async (message) => {
          got.push(message.payload);
        });
        await reader.drain();
        expect(got).toEqual([]);
      } finally {
        await harness.close();
      }
    });

    test("lagMs dedupes the same id across overlapping polls", async () => {
      const harness = await variant.open();
      try {
        const news = signal.broadcast("news");
        const signals = new Map<string, SignalDecl>([[news.name, news]]);
        const bus = await harness.open({ signals, lagMs: 30_000 });
        const got: unknown[] = [];
        await bus.subscribe("news", "a", async (message) => {
          got.push(message.payload);
        });
        await bus.emit("news", { n: 1 });
        await bus.drain();
        await bus.drain();
        expect(got).toEqual([{ n: 1 }]);
      } finally {
        await harness.close();
      }
    });

    test("a pass reads each delivered row once, and purges at most once a second", async () => {
      const harness = await variant.open();
      try {
        const news = signal.broadcast("news");
        const table = createModelSignalTable(harness.db);
        let rows = 0;
        let purges = 0;
        const counted: SignalTable<EngineTx> = {
          ...table,
          listen: undefined,
          async readFanout(lower, seen) {
            const read = await table.readFanout(lower, seen);
            rows += read.rows.length;
            return read;
          },
          async deleteBroadcastBefore(cutoff) {
            purges += 1;
            await table.deleteBroadcastBefore(cutoff);
          },
        };
        const bus = await createTableSignalBus(counted, {
          signals: new Map([[news.name, news]]),
        });
        const got: unknown[] = [];
        await bus.subscribe("news", "a", async (message) => {
          got.push(message.payload);
        });
        for (let n = 0; n < 3; n++) await bus.emit("news", { n });
        for (let pass = 0; pass < 5; pass++) await bus.drain();
        expect(got).toHaveLength(3);
        expect(rows).toBe(3);
        expect(purges).toBe(1);
        await bus.close();
      } finally {
        await harness.close();
      }
    });

    test("a bus with only once signals never polls for fan-out", async () => {
      const harness = await variant.open();
      try {
        const job = signal.once("job");
        const table = createModelSignalTable(harness.db);
        let passes = 0;
        const bus = await createTableSignalBus(
          {
            ...table,
            listen: undefined,
            readFanout: (lower, seen) => {
              passes += 1;
              return table.readFanout(lower, seen);
            },
          } satisfies SignalTable<EngineTx>,
          { signals: new Map([[job.name, job]]) },
        );
        const got: unknown[] = [];
        await bus.subscribe("job", "a", async (message) => {
          got.push(message.payload);
        });
        await bus.emit("job", { n: 1 });
        await bus.drain();
        expect(got).toEqual([{ n: 1 }]);
        expect(passes).toBe(0);
        await bus.close();
      } finally {
        await harness.close();
      }
    });
  });
}
