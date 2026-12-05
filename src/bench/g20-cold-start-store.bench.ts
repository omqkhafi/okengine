/**
 * G20 — cold start and memory of an app with a store.
 *
 * Fresh `bun run src/bench/cold-start-probe.ts <arm>` processes, 10 per arm after
 * one discarded warm-up round, arms rotated so none always goes first:
 *   none     no store — the row `g11` / `src/release/measure.ts` measure
 *   legacy   a 0.24 `store.sql`, journal and runs on PostgreSQL
 *   okmodel  an OKModel `store.sql` of 33 tables (22 engine, 3 auth, 5 vault, 3 application)
 *            with the engine state on it
 * Each store arm has its own database on the one server, tables already in place.
 * Reported per arm (median, min, max of 10): server listening, boot, first request,
 * all three, and RSS after boot and after the first request; the `okmodel` arm adds
 * its first write on the engine client (`firstWriteMs`).
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g20-cold-start-store.bench.ts --timeout 600000
 * Env: OKE_BENCH_CAL=1 runs 3 rounds.
 */

import { describe, expect, test } from "bun:test";
import { open } from "okmodel/pg/bun";
import { testing } from "okmodel/testing";

import { isolatedPostgres } from "../tables/test-helpers.ts";
import { benchAppSchema } from "./lib/app-schema.ts";
import { LIVE_PG } from "./lib/infra.ts";
import { DISCLAIMER, HARDWARE, median, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const ROUNDS = process.env.OKE_BENCH_CAL === "1" ? 3 : 10;
const ROOT = `${import.meta.dir}/../..`;
const ARMS = ["none", "legacy", "okmodel"] as const;
type Arm = (typeof ARMS)[number];
const FIELDS = [
  "serveMs",
  "bootMs",
  "firstRequestMs",
  "readyMs",
  "rssBootMb",
  "rssRequestMb",
] as const;

interface Sample {
  readonly serveMs: number;
  readonly bootMs: number;
  readonly firstRequestMs: number;
  /** The first write on the engine client; 0 for the arms that have none. */
  readonly firstWriteMs: number;
  readonly readyMs: number;
  readonly rssBootMb: number;
  readonly rssRequestMb: number;
  readonly engineOnModel: boolean;
}

const iso = ENABLED
  ? { legacy: await isolatedPostgres(LIVE_PG), okmodel: await isolatedPostgres(LIVE_PG) }
  : undefined;

/** Boot one fresh process of `arm`. */
async function probe(arm: Arm): Promise<Sample> {
  const url = arm === "none" ? undefined : iso![arm]!.url;
  const proc = Bun.spawn(["bun", "run", "src/bench/cold-start-probe.ts", arm], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...(url !== undefined ? { DATABASE_URL: url } : {}) },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = stdout.trim().split("\n").at(-1) ?? "";
  if (code !== 0 || !line.startsWith("{"))
    throw new Error(`${arm} probe failed: ${stderr || stdout}`);
  return JSON.parse(line) as Sample;
}

describe.skipIf(!ENABLED)("G20 — cold start and memory with a store", () => {
  test(`${ROUNDS} fresh processes per arm`, async () => {
    // The OKModel tables come from its migrations; the legacy ones from its run-time DDL, on first boot.
    await testing(benchAppSchema(), { driver: open({ url: iso!.okmodel!.url }) });
    const samples: Record<Arm, Sample[]> = { none: [], legacy: [], okmodel: [] };

    for (let round = -1; round < ROUNDS; round++) {
      const turn = Math.max(round, 0) % ARMS.length;
      for (const arm of [...ARMS.slice(turn), ...ARMS.slice(0, turn)]) {
        const sample = await probe(arm);
        if (round >= 0) samples[arm].push(sample);
      }
      if (round >= 0) console.log(`[G20] round ${round + 1}/${ROUNDS}`);
    }

    const metrics: Record<string, number> = {
      rounds: ROUNDS,
      okmodelTables: benchAppSchema().tables.length,
    };
    for (const arm of ARMS) {
      for (const field of arm === "okmodel" ? [...FIELDS, "firstWriteMs" as const] : FIELDS) {
        const values = samples[arm].map((s) => s[field]);
        const key = `${arm}.${field}`;
        metrics[`${key}.median`] = Number(median(values).toFixed(2));
        metrics[`${key}.min`] = Number(Math.min(...values).toFixed(2));
        metrics[`${key}.max`] = Number(Math.max(...values).toFixed(2));
      }
    }
    console.log("[G20] metrics:", JSON.stringify(metrics));
    const path = await writeArtifact({
      group: "G20-cold-start-store",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g20-cold-start-store.bench.ts --timeout 600000",
      metrics,
      issues: [],
      fixes: [],
      remeasured: null,
    });
    console.log(`[G20] artifact: ${path}`);

    expect(samples.okmodel.every((s) => s.engineOnModel)).toBe(true);
    expect(samples.legacy.some((s) => s.engineOnModel)).toBe(false);
  }, 600_000);
});
