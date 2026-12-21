/**
 * G18c — the one-statement durable KV calls against a raw `Bun.SQL` floor.
 *
 * `get` (hit and miss) and `delete` send one statement and open no transaction on
 * either path, so a gap between the 0.24 path and OKModel there is not okengine's
 * statement count. Six arms run the same operation on the same table shape:
 *
 *   raw         `Bun.SQL.unsafe` on a pool of one, running the 0.24 path's statement — the floor
 *   same        the same pool running the exact SQL text the OKModel client sends (all five
 *               columns, `limit 2`): `same − raw` is the shape of that statement
 *   unprepared  that pool with `prepare: false`, the way OKModel's Bun adapter opens its own:
 *               `unprepared − same` is what giving up cached named statements costs
 *   bare        the OKModel client's own `one()` / `delete()`, no okengine code around it:
 *               `bare − unprepared` is the client's own code
 *   legacy      the 0.24 SQL path (`elements/store/kv-sql.ts`)
 *   okmodel     okengine's KV adapter on the OKModel client (`engine-state/kv.ts`):
 *               `okmodel − bare` is okengine's adapter (error mapping, live-row check, decode)
 *
 * The arms alternate run by run, median of 10 runs after a discarded warm-up, in a warm process.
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
const ARMS = ["raw", "same", "unprepared", "bare", "legacy", "okmodel"] as const;
type Arm = (typeof ARMS)[number];

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;
const metrics: Record<string, number> = {};
let pair: EnginePair;
let raw: Bun.SQL;
let unprepared: Bun.SQL;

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
  const over = (top: Arm, bottom: Arm) =>
    Number((result.arms[top].msPerOp / result.arms[bottom].msPerOp).toFixed(2));
  metrics[`${label}.okmodelOverRaw`] = over("okmodel", "raw");
  metrics[`${label}.okmodelOverBare`] = over("okmodel", "bare");
  metrics[`${label}.bareOverRaw`] = over("bare", "raw");
  metrics[`${label}.sameOverRaw`] = over("same", "raw");
  metrics[`${label}.unpreparedOverSame`] = over("unprepared", "same");
  metrics[`${label}.bareOverUnprepared`] = over("bare", "unprepared");
  metrics[`${label}.legacyOverRaw`] = over("legacy", "raw");
  console.log(`[G18c] ${label}: ${parts.join(" · ")}`);
}

describe.skipIf(!ENABLED)("G18c — durable KV against a raw Bun.SQL floor", () => {
  beforeAll(async () => {
    pair = await openEnginePair(iso!.url);
    raw = new Bun.SQL(iso!.url, { max: 1 });
    unprepared = new Bun.SQL(iso!.url, { max: 1, prepare: false });
  }, 30_000);

  afterAll(async () => {
    await raw?.close();
    await unprepared?.close();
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
    const bare = pair.model.db.oke_kv;
    const key = (i: number) => `tenant${i % TENANTS}:k${i}`;
    const options = { runs: RUNS, opsPerRun: OPS };
    const total = (RUNS + 1) * OPS;

    // The same rows on every arm's namespace: key(i) for every i any arm will read.
    for (let i = 0; i < total; i++) {
      await kv.legacy.set(key(i), { v: i });
      await kv.okmodel.set(key(i), { v: i });
      for (const namespace of ["floor-raw", "floor-same", "floor-unprepared", "floor-bare"]) {
        await raw.unsafe(
          `INSERT INTO oke_kv (namespace, key, value, expires_at, updated_at) VALUES ($1, $2, CAST($3 AS JSONB), NULL, $4)`,
          [namespace, key(i), JSON.stringify({ v: i }), Date.now()],
        );
      }
    }
    const select = `SELECT value FROM oke_kv WHERE namespace = $1 AND key = $2 AND (expires_at IS NULL OR expires_at > $3)`;
    // What the OKModel client sends for `one({ where: { namespace, key } })` and `delete(...)`.
    const clientSelect = `select t."namespace", t."key", t."value", t."expires_at", t."updated_at" from "oke_kv" t where t."namespace" = $1 and t."key" = $2 limit 2`;
    const clientDelete = `delete from "oke_kv" as t where t."namespace" = $1 and t."key" = $2`;

    const hit = (i: number, got: unknown) => {
      if (got === undefined) throw new Error(`miss at ${i}`);
    };
    record(
      "kv.get-hit",
      await alternateMany(
        ARMS,
        {
          raw: async (i) => hit(i, (await raw.unsafe(select, ["floor-raw", key(i), now()]))[0]),
          same: async (i) => hit(i, (await raw.unsafe(clientSelect, ["floor-same", key(i)]))[0]),
          unprepared: async (i) =>
            hit(i, (await unprepared.unsafe(clientSelect, ["floor-unprepared", key(i)]))[0]),
          bare: async (i) =>
            hit(i, (await bare.one({ where: { namespace: "floor-bare", key: key(i) } }))?.value),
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
          same: (i) => raw.unsafe(clientSelect, ["floor-same", `missing-${i}`]),
          unprepared: (i) => unprepared.unsafe(clientSelect, ["floor-unprepared", `missing-${i}`]),
          bare: (i) => bare.one({ where: { namespace: "floor-bare", key: `missing-${i}` } }),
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
          same: (i) => raw.unsafe(clientDelete, ["floor-same", key(i)]),
          unprepared: (i) => unprepared.unsafe(clientDelete, ["floor-unprepared", key(i)]),
          bare: (i) => bare.delete({ where: { namespace: "floor-bare", key: key(i) } }),
          legacy: (i) => kv.legacy.delete(key(i)),
          okmodel: (i) => kv.okmodel.delete(key(i)),
        },
        options,
      ),
    );
  }, 600_000);
});
