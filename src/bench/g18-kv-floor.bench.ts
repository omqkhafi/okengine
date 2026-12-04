/**
 * G18c — the one-statement durable KV calls against a raw `Bun.SQL` floor.
 *
 * `get` (hit and miss) and `delete` send one statement and open no transaction on
 * either path, so a gap between the 0.24 path and OKModel there is the client's
 * own fixed cost, not okengine's statement count. This group puts a third arm next
 * to them: `Bun.SQL.unsafe` running the same statement on the same table. The
 * three arms alternate run by run, median of 10 runs after a discarded warm-up.
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g18-kv-floor.bench.ts --timeout 600000
 * Env: OKE_BENCH_CAL=1 shrinks every run for a calibration pass.
 */

import { afterAll, beforeAll, describe, test } from "bun:test";

import { isolatedPostgres } from "../tables/test-helpers.ts";
import { openEnginePair, type EnginePair } from "./lib/engine-pair.ts";
import { LIVE_PG } from "./lib/infra.ts";
import { alternateMany, type ManyResult } from "./lib/pair.ts";
import { DISCLAIMER, HARDWARE, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const CAL = process.env.OKE_BENCH_CAL === "1";
const RUNS = CAL ? 3 : 10;
const OPS = CAL ? 200 : 2_000;
const TENANTS = 8;
const ARMS = ["raw", "legacy", "okmodel"] as const;
type Arm = (typeof ARMS)[number];

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;
const metrics: Record<string, number> = {};
let pair: EnginePair;
let raw: Bun.SQL;

function record(label: string, result: ManyResult<Arm>): void {
  metrics[`${label}.runs`] = result.runs;
  metrics[`${label}.opsPerRun`] = result.opsPerRun;
  const parts: string[] = [];
  for (const arm of ARMS) {
    for (const [key, value] of Object.entries(result.arms[arm])) {
      metrics[`${label}.${arm}.${key}`] = value;
    }
    parts.push(`${arm} ${result.arms[arm].msPerOp}ms`);
  }
  metrics[`${label}.okmodelOverRaw`] = Number(
    (result.arms.okmodel.msPerOp / result.arms.raw.msPerOp).toFixed(2),
  );
  metrics[`${label}.legacyOverRaw`] = Number(
    (result.arms.legacy.msPerOp / result.arms.raw.msPerOp).toFixed(2),
  );
  console.log(`[G18c] ${label}: ${parts.join(" · ")}`);
}

describe.skipIf(!ENABLED)("G18c — durable KV against a raw Bun.SQL floor", () => {
  beforeAll(async () => {
    pair = await openEnginePair(iso!.url);
    raw = new Bun.SQL(iso!.url, { max: 1 });
  }, 30_000);

  afterAll(async () => {
    await raw?.close();
    await pair?.close();
    const path = await writeArtifact({
      group: "G18c-kv-floor",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g18-kv-floor.bench.ts --timeout 600000",
      metrics,
      issues: [],
      fixes: [],
      remeasured: null,
    });
    console.log(`[G18c] artifact: ${path}`);
  });

  test("get hit, get miss, delete", async () => {
    const now = () => Date.now();
    const kv = {
      legacy: await pair.legacy.kv("floor-legacy", now),
      okmodel: await pair.model.kv("floor-okmodel", now),
    };
    const key = (i: number) => `tenant${i % TENANTS}:k${i}`;
    const options = { runs: RUNS, opsPerRun: OPS };
    const total = (RUNS + 1) * OPS;

    // The same rows on every arm's namespace: key(i) for every i any arm will read.
    for (let i = 0; i < total; i++) {
      await kv.legacy.set(key(i), { v: i });
      await kv.okmodel.set(key(i), { v: i });
      await raw.unsafe(
        `INSERT INTO oke_kv (namespace, key, value, expires_at, updated_at) VALUES ($1, $2, CAST($3 AS JSONB), NULL, $4)`,
        ["floor-raw", key(i), JSON.stringify({ v: i }), Date.now()],
      );
    }
    const select = `SELECT value FROM oke_kv WHERE namespace = $1 AND key = $2 AND (expires_at IS NULL OR expires_at > $3)`;

    const hit = (i: number, got: unknown) => {
      if (got === undefined) throw new Error(`miss at ${i}`);
    };
    record(
      "kv.get-hit",
      await alternateMany(
        ARMS,
        {
          raw: async (i) => hit(i, (await raw.unsafe(select, ["floor-raw", key(i), now()]))[0]),
          legacy: async (i) => hit(i, await kv.legacy.get(key(i))),
          okmodel: async (i) => hit(i, await kv.okmodel.get(key(i))),
        },
        options,
      ),
    );
    record(
      "kv.get-miss",
      await alternateMany(
        ARMS,
        {
          raw: (i) => raw.unsafe(select, ["floor-raw", `missing-${i}`, now()]),
          legacy: (i) => kv.legacy.get(`missing-${i}`),
          okmodel: (i) => kv.okmodel.get(`missing-${i}`),
        },
        options,
      ),
    );
    record(
      "kv.delete",
      await alternateMany(
        ARMS,
        {
          raw: (i) =>
            raw.unsafe(`DELETE FROM oke_kv WHERE namespace = $1 AND key = $2`, [
              "floor-raw",
              key(i),
            ]),
          legacy: (i) => kv.legacy.delete(key(i)),
          okmodel: (i) => kv.okmodel.delete(key(i)),
        },
        options,
      ),
    );
  }, 600_000);
});
