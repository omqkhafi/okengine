/**
 * G18b — signals, 0.24 SQL path against OKModel, one PostgreSQL server.
 *
 * Same arrangement as G18 (`lib/engine-pair.ts`, `lib/pair.ts`): both buses use
 * the same tables, arms alternate, every figure is the median of 10 runs after a
 * discarded warm-up. Three groups:
 *   - publish to deliver, one `once` message at a time (`emit` then `drain`);
 *   - `once` throughput at the sizes of `g03-signal-once` (200 messages, 1–16
 *     competing consumers);
 *   - `broadcast` fan-out, N subscribers each receiving every message.
 * Each arm declares its own signal names, so one bus never claims the other's rows.
 * Wakeups are the explicit `drain()` the boot loop polls with (Bun.SQL has no LISTEN).
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g18-signal-pair.bench.ts --timeout 900000
 * Env: OKE_BENCH_CAL=1 shrinks every run for a calibration pass.
 */

import { afterAll, beforeAll, describe, test } from "bun:test";

import type { SignalBus } from "../drivers/signal-types.ts";
import { signal, type SignalDecl } from "../elements/signal/declare.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { openEnginePair, type EnginePair } from "./lib/engine-pair.ts";
import { LIVE_PG, waitFor } from "./lib/infra.ts";
import {
  alternate,
  alternateBatches,
  ARMS,
  pairMetrics,
  type ArmName,
  type PairResult,
} from "./lib/pair.ts";
import { DISCLAIMER, HARDWARE, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const CAL = process.env.OKE_BENCH_CAL === "1";
const RUNS = CAL ? 3 : 10;
/** Messages per run of the latency group. */
const OPS = CAL ? 50 : 200;
/** Messages per run of the throughput group — `g03-signal-once`. */
const MESSAGES = CAL ? 50 : 200;
const CONSUMERS = CAL ? [1, 4] : [1, 2, 4, 8, 16];
/** Broadcast subscribers and messages per run. */
const SUBSCRIBERS = CAL ? [10] : [10, 50, 200];
const BROADCASTS = CAL ? 5 : 20;
const DRAIN_TIMEOUT_MS = 60_000;

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;

const metrics: Record<string, number> = {};
const issues: string[] = [];
let pair: EnginePair;

function record(label: string, result: PairResult): void {
  Object.assign(metrics, pairMetrics(label, result));
  console.log(
    `[G18b] ${label}: legacy ${result.legacy.msPerOp}ms/op (${result.legacy.opsPerSec}/s) · ` +
      `okmodel ${result.okmodel.msPerOp}ms/op (${result.okmodel.opsPerSec}/s) · ` +
      `×${metrics[`${label}.ratio`]}`,
  );
}

/** One bus per arm, each declaring `<name>-<arm>`. */
async function openBuses(
  declare: (name: string) => SignalDecl,
  names: readonly string[],
): Promise<Record<ArmName, { bus: SignalBus; name: (base: string) => string }>> {
  const out = {} as Record<ArmName, { bus: SignalBus; name: (base: string) => string }>;
  for (const arm of ARMS) {
    const name = (base: string) => `${base}-${arm}`;
    const decls = new Map(names.map((base) => [name(base), declare(name(base))]));
    const bus = arm === "legacy" ? await pair.legacy.signal(decls) : await pair.modelSignal(decls);
    out[arm] = { bus, name };
  }
  return out;
}

/** Drain until `delivered()` reaches `target`. */
async function drainUntil(bus: SignalBus, delivered: () => number, target: number): Promise<void> {
  const ok = await waitFor(async () => {
    await bus.drain();
    return delivered() >= target;
  }, DRAIN_TIMEOUT_MS);
  if (!ok) throw new Error(`drain: ${delivered()}/${target} delivered in ${DRAIN_TIMEOUT_MS}ms`);
}

describe.skipIf(!ENABLED)("G18b — signals: 0.24 SQL path vs OKModel", () => {
  beforeAll(async () => {
    pair = await openEnginePair(iso!.url);
  }, 30_000);

  afterAll(async () => {
    await pair?.close();
    const path = await writeArtifact({
      group: "G18b-signal-pair",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g18-signal-pair.bench.ts --timeout 900000",
      metrics,
      issues,
      fixes: [],
      remeasured: null,
    });
    console.log(`[G18b] artifact: ${path}`);
  });

  test("once: publish to deliver, one message at a time", async () => {
    const buses = await openBuses(
      (n) => signal.once(n, { retries: 2, deadLetter: true }),
      ["once"],
    );
    const got: Record<ArmName, number> = { legacy: 0, okmodel: 0 };
    for (const arm of ARMS) {
      await buses[arm].bus.subscribe(buses[arm].name("once"), `latency-${arm}`, async () => {
        got[arm]++;
      });
    }
    const op = (arm: ArmName) => async (i: number) => {
      const before = got[arm];
      await buses[arm].bus.emit(buses[arm].name("once"), { i });
      await drainUntil(buses[arm].bus, () => got[arm], before + 1);
    };
    record(
      "signal.once-latency",
      await alternate(
        { legacy: op("legacy"), okmodel: op("okmodel") },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );
  }, 600_000);

  test("once: 200 messages x competing consumers", async () => {
    const buses = await openBuses(
      (n) => signal.once(n, { retries: 2, deadLetter: true }),
      ["sweep"],
    );
    for (const consumers of CONSUMERS) {
      const got: Record<ArmName, number> = { legacy: 0, okmodel: 0 };
      const unsubscribe: Array<() => void | Promise<void>> = [];
      for (const arm of ARMS) {
        for (let c = 0; c < consumers; c++) {
          unsubscribe.push(
            await buses[arm].bus.subscribe(
              buses[arm].name("sweep"),
              `c${consumers}-${arm}-${c}`,
              async () => {
                got[arm]++;
              },
            ),
          );
        }
      }
      const batch = (arm: ArmName) => async () => {
        const before = got[arm];
        // Emit in small concurrent batches, as `g03-signal-once` does.
        for (let sent = 0; sent < MESSAGES; sent += 25) {
          await Promise.all(
            Array.from({ length: Math.min(25, MESSAGES - sent) }, (_, k) =>
              buses[arm].bus.emit(buses[arm].name("sweep"), { consumers, n: sent + k }),
            ),
          );
        }
        await drainUntil(buses[arm].bus, () => got[arm], before + MESSAGES);
        if (got[arm] !== before + MESSAGES) throw new Error(`${arm}: delivered more than emitted`);
        return MESSAGES;
      };
      record(
        `signal.once-c${consumers}`,
        await alternateBatches(
          { legacy: batch("legacy"), okmodel: batch("okmodel") },
          { runs: RUNS, opsPerRun: MESSAGES },
        ),
      );
      for (const off of unsubscribe) await off();
    }
  }, 600_000);

  test("broadcast: N subscribers each receive every message", async () => {
    const buses = await openBuses((n) => signal.broadcast(n), ["fan"]);
    for (const subscribers of SUBSCRIBERS) {
      const got: Record<ArmName, number> = { legacy: 0, okmodel: 0 };
      const unsubscribe: Array<() => void | Promise<void>> = [];
      for (const arm of ARMS) {
        for (let s = 0; s < subscribers; s++) {
          unsubscribe.push(
            await buses[arm].bus.subscribe(
              buses[arm].name("fan"),
              `n${subscribers}-${arm}-${s}`,
              async () => {
                got[arm]++;
              },
            ),
          );
        }
      }
      const deliveries = subscribers * BROADCASTS;
      const batch = (arm: ArmName) => async () => {
        const before = got[arm];
        for (let n = 0; n < BROADCASTS; n++) {
          await buses[arm].bus.emit(buses[arm].name("fan"), { subscribers, n });
        }
        await drainUntil(buses[arm].bus, () => got[arm], before + deliveries);
        return deliveries;
      };
      record(
        `signal.fanout-n${subscribers}`,
        await alternateBatches(
          { legacy: batch("legacy"), okmodel: batch("okmodel") },
          { runs: RUNS, opsPerRun: deliveries },
        ),
      );
      for (const off of unsubscribe) await off();
    }
  }, 600_000);
});
