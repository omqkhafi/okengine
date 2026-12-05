/**
 * G18 — engine state, 0.24 SQL path against OKModel, one PostgreSQL server.
 *
 * The two paths read and write the same tables (see `lib/engine-pair.ts`), arms
 * alternate run by run (`lib/pair.ts`), and every figure is the median of 10
 * runs after one discarded warm-up run. Groups: durable KV, runs, journal,
 * cron lease, idempotency, channel ledger. Signals are G18b.
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g18-engine-state-pair.bench.ts --timeout 900000
 * Env: OKE_BENCH_CAL=1 shrinks every run for a calibration pass.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { DeliveryReceipt } from "../elements/channel/receipts.ts";
import type { CronRow } from "../elements/clock/reconcile.ts";
import type { JournalEntry, JournalRun, JournalWriteFence } from "../kernel/journal.ts";
import type { IdempotencyScope, IdempotencyStore } from "../kernel/idempotency-store.ts";
import type { WideEvent } from "../runs/types.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { openEnginePair, type EnginePair } from "./lib/engine-pair.ts";
import { LIVE_PG } from "./lib/infra.ts";
import { alternate, alternateBatches, recordPair, type PairResult } from "./lib/pair.ts";
import { DISCLAIMER, HARDWARE, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const CAL = process.env.OKE_BENCH_CAL === "1";
const RUNS = CAL ? 3 : 10;
/** Operations per run of a short operation. */
const OPS = CAL ? 50 : 200;
/** Operations per run of the durable KV phases — the size of `g08-store-kv-durable`. */
const KV_OPS = CAL ? 200 : 2_000;
/** Rows in `oke_runs` when the query phase starts, and calls per run. */
const QUERY_OPS = CAL ? 3 : 10;
const TENANTS = 8;

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;

const metrics: Record<string, number> = {};
const issues: string[] = [];
let pair: EnginePair;

const record = (label: string, result: PairResult) => recordPair(metrics, "[G18]", label, result);

describe.skipIf(!ENABLED)("G18 — engine state: 0.24 SQL path vs OKModel", () => {
  beforeAll(async () => {
    pair = await openEnginePair(iso!.url);
  }, 30_000);

  afterAll(async () => {
    await pair?.close();
    const path = await writeArtifact({
      group: "G18-engine-state-pair",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g18-engine-state-pair.bench.ts --timeout 900000",
      metrics,
      issues,
      fixes: [],
      remeasured: null,
    });
    console.log(`[G18] artifact: ${path}`);
  });

  test("durable KV (get-hit, get-miss, set, delete)", async () => {
    const now = () => Date.now();
    // Legacy opens first: it creates oke_kv.
    const kv = {
      legacy: await pair.legacy.kv("bench-legacy", now),
      okmodel: await pair.model.kv("bench-okmodel", now),
    };
    const key = (i: number) => `tenant${i % TENANTS}:k${i}`;
    const options = { runs: RUNS, opsPerRun: KV_OPS };

    record(
      "kv.set",
      await alternate(
        {
          legacy: (i) => kv.legacy.set(key(i), { v: i }),
          okmodel: (i) => kv.okmodel.set(key(i), { v: i }),
        },
        options,
      ),
    );
    const hit = (side: "legacy" | "okmodel") => async (i: number) => {
      const got = (await kv[side].get(key(i))) as { v: number } | undefined;
      if (got?.v !== i) throw new Error(`${side}: get mismatch at ${i}`);
    };
    record(
      "kv.get-hit",
      await alternate({ legacy: hit("legacy"), okmodel: hit("okmodel") }, options),
    );
    record(
      "kv.get-miss",
      await alternate(
        {
          legacy: (i) => kv.legacy.get(`missing-${i}`),
          okmodel: (i) => kv.okmodel.get(`missing-${i}`),
        },
        options,
      ),
    );
    record(
      "kv.delete",
      await alternate(
        { legacy: (i) => kv.legacy.delete(key(i)), okmodel: (i) => kv.okmodel.delete(key(i)) },
        options,
      ),
    );
  }, 600_000);

  test("runs (append, query)", async () => {
    const legacy = await pair.legacy.runs();
    const model = pair.model.runs();
    const event = (id: string): WideEvent =>
      ({
        id,
        flow: "bench",
        trigger: "internal",
        plane: "user",
        gates: [],
        cache: "none",
        effects: [],
        logs: [],
        durationMs: 3,
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_000_003,
        dimensions: { flow: "bench" },
        error: null,
      }) as unknown as WideEvent;

    const append = record(
      "runs.append",
      await alternate(
        {
          legacy: (i) => legacy.append(event(`legacy-${i}`)),
          okmodel: (i) => model.append(event(`okmodel-${i}`)),
        },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );
    // Each path answers its own dialect: the 0.24 driver forwards SQL to the
    // table, OKModel's runs the Console `FROM runs` dialect over every stored event.
    const rows = (RUNS + 1) * OPS;
    metrics["runs.query.rowsPerArm"] = rows;
    const count = (side: string, text: string) => async () => {
      const got = await (side === "legacy" ? legacy : model).query(text);
      if (Number(got[0]?.n) !== rows * 2) {
        throw new Error(`${side}: count ${String(got[0]?.n)}, expected ${rows * 2}`);
      }
    };
    record(
      "runs.query-count",
      await alternate(
        {
          legacy: count("legacy", "SELECT count(*) AS n FROM oke_runs"),
          okmodel: count("okmodel", "SELECT count(*) AS n FROM runs"),
        },
        { runs: RUNS, opsPerRun: QUERY_OPS },
      ),
    );
    expect(append.legacy.opsPerSec).toBeGreaterThan(0);
  }, 600_000);

  test("journal (claim, append, update)", async () => {
    const stores = { legacy: pair.legacy.journal, okmodel: pair.model.journal() };
    const POOL = 50;
    const LEASE_MS = 3_600_000;
    const step = (n: number): JournalEntry =>
      ({ kind: "step", name: `s${n}`, value: { n }, at: n }) as JournalEntry;
    const run = (id: string): JournalRun => ({
      id,
      flow: "bench",
      input: { id },
      status: "running",
      entries: [],
      createdAt: 1,
      updatedAt: 1,
    });

    // A pool of runs per arm, so a phase's ops spread over runs like concurrent flows would.
    const ids = (side: string) => Array.from({ length: POOL }, (_, n) => `${side}-run-${n}`);
    const fences: Record<string, JournalWriteFence> = {};
    const snapshots: Record<string, JournalRun> = {};
    for (const side of ["legacy", "okmodel"] as const) {
      for (const id of ids(side)) await stores[side].put(run(id));
    }

    const created = { legacy: 0, okmodel: 0 };
    record(
      "journal.put",
      await alternate(
        {
          legacy: () => stores.legacy.put(run(`legacy-new-${created.legacy++}`)),
          okmodel: () => stores.okmodel.put(run(`okmodel-new-${created.okmodel++}`)),
        },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );

    // A header with its entries: one statement on the 0.24 path, a transaction of two on OKModel.
    const withEntries = (id: string): JournalRun => ({
      ...run(id),
      entries: [step(0), step(1), step(2)],
    });
    record(
      "journal.put-entries",
      await alternate(
        {
          legacy: () => stores.legacy.put(withEntries(`legacy-new-${created.legacy++}`)),
          okmodel: () => stores.okmodel.put(withEntries(`okmodel-new-${created.okmodel++}`)),
        },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );

    // Claim = acquireLease on a free run. A fresh holder id per op makes each claim a take-over.
    const claimNow = Date.now();
    const claim = (side: "legacy" | "okmodel") => async (i: number) => {
      const won = await stores[side].acquireLease!(
        `${side}-run-${i % POOL}`,
        `holder-${i}`,
        claimNow + i * (LEASE_MS + 1),
        LEASE_MS,
      );
      if (!won) throw new Error(`${side}: lease not won at ${i}`);
    };
    record(
      "journal.claim",
      await alternate(
        { legacy: claim("legacy"), okmodel: claim("okmodel") },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );

    // Hold one lease per run for the writes that follow, and keep its fence. The
    // claim phase pushed every lease's expiry out, so take over past the last one.
    const base = claimNow + (RUNS + 1) * OPS * (LEASE_MS + 1) + LEASE_MS;
    for (const side of ["legacy", "okmodel"] as const) {
      for (const id of ids(side)) {
        expect(await stores[side].acquireLease!(id, "writer", base, LEASE_MS)).toBe(true);
        snapshots[id] = (await stores[side].get(id))!;
        fences[id] = { lockedBy: "writer", leaseToken: snapshots[id].leaseToken!, now: base + 1 };
      }
    }
    const target = (side: string, i: number) => ({
      id: `${side}-run-${i % POOL}`,
      seq: Math.floor(i / POOL),
    });
    const append = (side: "legacy" | "okmodel") => (i: number) => {
      const { id, seq } = target(side, i);
      return stores[side].appendEntry!(id, seq, step(i), fences[id]!);
    };
    const options = { runs: RUNS, opsPerRun: OPS };
    record(
      "journal.append",
      await alternate({ legacy: append("legacy"), okmodel: append("okmodel") }, options),
    );
    const update = (side: "legacy" | "okmodel") => (i: number) => {
      const { id, seq } = target(side, i);
      return stores[side].updateEntry!(id, seq, step(i + 1), fences[id]!);
    };
    record(
      "journal.update",
      await alternate({ legacy: update("legacy"), okmodel: update("okmodel") }, options),
    );
    const header = (side: "legacy" | "okmodel") => (i: number) => {
      const id = `${side}-run-${i % POOL}`;
      return stores[side].put({ ...snapshots[id]!, updatedAt: i }, fences[id]);
    };
    record(
      "journal.put-fenced",
      await alternate({ legacy: header("legacy"), okmodel: header("okmodel") }, options),
    );

    // The decision resume path: a take-over that reads the run under its lock, rewrites it,
    // and keeps the lease, in one transaction. Past every lease the phases above took.
    const casBase = base + (RUNS + 1) * OPS * (LEASE_MS + 1) + LEASE_MS;
    const cas = (side: "legacy" | "okmodel") => async (i: number) => {
      const result = await stores[side].cas!(
        `${side}-run-${i % POOL}`,
        `cas-${i}`,
        casBase + i * (LEASE_MS + 1),
        LEASE_MS,
        (current) => ({ ...current, updatedAt: i }),
      );
      if (result !== "ok") throw new Error(`${side}: cas did not take the run at ${i}`);
    };
    record(
      "journal.cas",
      await alternate({ legacy: cas("legacy"), okmodel: cas("okmodel") }, options),
    );
  }, 600_000);

  test("cron lease claim", async () => {
    const stores = { legacy: pair.legacy.crons, okmodel: pair.model.crons() };
    const row = (name: string): CronRow => ({
      name,
      effectiveEvery: "1h",
      timezone: "UTC",
      overridable: true,
      status: "active",
      nextRunAt: 5_000,
    });
    await stores.legacy.put(row("bench-legacy"));
    await stores.okmodel.put(row("bench-okmodel"));
    const LEASE_MS = 500;
    // Won: the clock jumps past the previous lease on every op.
    const won = (side: "legacy" | "okmodel") => async (i: number) => {
      const ok = await stores[side].acquireLease(
        `bench-${side}`,
        `node-${i}`,
        10_000 + i * 1_000,
        LEASE_MS,
      );
      if (!ok) throw new Error(`${side}: lease not won at ${i}`);
    };
    record(
      "cron.claim-won",
      await alternate(
        { legacy: won("legacy"), okmodel: won("okmodel") },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );
    // Held: another instance asks inside the live lease (the common case in a fleet).
    const held = (side: "legacy" | "okmodel") => async (i: number) => {
      const at = 11_000_000;
      if (i === 0) await stores[side].acquireLease(`bench-${side}`, "leader", at, 3_600_000);
      const ok = await stores[side].acquireLease(
        `bench-${side}`,
        `follower-${i}`,
        at + 1,
        LEASE_MS,
      );
      if (ok) throw new Error(`${side}: held lease taken at ${i}`);
    };
    record(
      "cron.claim-held",
      await alternate(
        { legacy: held("legacy"), okmodel: held("okmodel") },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );
  }, 300_000);

  test("idempotency (claim, complete, replay)", async () => {
    const stores: Record<"legacy" | "okmodel", IdempotencyStore> = {
      legacy: pair.legacy.journal.idempotency!,
      okmodel: pair.model.idempotency(),
    };
    const NOW = Date.now();
    const scope = (side: string, i: number): IdempotencyScope => ({
      tenant: "bench",
      principal: "p",
      flow: `flow-${side}`,
      key: `key-${i}`,
    });
    const claim = (side: "legacy" | "okmodel") => async (i: number) => {
      const got = await stores[side].claim({
        scope: scope(side, i),
        fingerprint: `fp-${i}`,
        claimToken: `token-${side}-${i}`,
        now: NOW,
        leaseMs: 30_000,
        ttlMs: 86_400_000,
      });
      if (got.kind !== "claimed") throw new Error(`${side}: ${got.kind} at ${i}`);
    };
    const options = { runs: RUNS, opsPerRun: OPS };
    record(
      "idempotency.claim",
      await alternate({ legacy: claim("legacy"), okmodel: claim("okmodel") }, options),
    );
    const complete = (side: "legacy" | "okmodel") => async (i: number) => {
      const ok = await stores[side].complete(scope(side, i), `token-${side}-${i}`, {
        status: 200,
        body: "ok",
      });
      if (!ok) throw new Error(`${side}: complete refused at ${i}`);
    };
    record(
      "idempotency.complete",
      await alternate({ legacy: complete("legacy"), okmodel: complete("okmodel") }, options),
    );
    const replay = (side: "legacy" | "okmodel") => async (i: number) => {
      const got = await stores[side].claim({
        scope: scope(side, i),
        fingerprint: `fp-${i}`,
        claimToken: `again-${i}`,
        now: NOW,
        leaseMs: 30_000,
        ttlMs: 86_400_000,
      });
      if (got.kind !== "replay") throw new Error(`${side}: ${got.kind} at ${i}`);
    };
    record(
      "idempotency.replay",
      await alternate({ legacy: replay("legacy"), okmodel: replay("okmodel") }, options),
    );
  }, 300_000);

  test("channel ledger (write burst + flush, open)", async () => {
    const ledgers = {
      legacy: await pair.legacy.channelLedger(),
      okmodel: await pair.model.channelLedger(),
    };
    const receipt = (side: string, n: number): DeliveryReceipt => ({
      id: `${side}-r${n}`,
      template: "welcome",
      to: `user${n}@example.com`,
      medium: "email",
      status: "sent",
      messageId: `${side}-m${n}`,
      attempts: [],
      at: 1_700_000_000_000 + n,
    });
    // One run = a burst of receipts and opt-outs, then the wait for the write-behind queue.
    const burst = (side: "legacy" | "okmodel") => async (run: number) => {
      const ledger = ledgers[side];
      for (let k = 0; k < OPS; k++) {
        const n = run * OPS + k;
        ledger.receipts.record(receipt(side, n));
        ledger.consent.optOut(`${side}-user${n}@example.com`, "email");
      }
      await ledger.flush();
      return OPS;
    };
    record(
      "ledger.write-flush",
      await alternateBatches(
        { legacy: burst("legacy"), okmodel: burst("okmodel") },
        { runs: RUNS, opsPerRun: OPS },
      ),
    );

    // Open loads every stored row, so it grows with the ledger.
    const open = (side: "legacy" | "okmodel") => async () => {
      await (side === "legacy" ? pair.legacy.channelLedger() : pair.model.channelLedger());
    };
    metrics["ledger.open.rowsPerArm"] = (RUNS + 1) * OPS * 2;
    record(
      "ledger.open",
      await alternate(
        { legacy: open("legacy"), okmodel: open("okmodel") },
        { runs: RUNS, opsPerRun: CAL ? 2 : 5 },
      ),
    );
  }, 300_000);
});
