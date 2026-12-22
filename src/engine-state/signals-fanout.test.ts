/**
 * Postgres broadcast/live fan-out: shared table, per-instance cursor.
 */

import { describe, expect, test } from "bun:test";
import { signal } from "../elements/signal.ts";
import type { SignalDecl } from "../elements/signal/declare.ts";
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
  });
}
