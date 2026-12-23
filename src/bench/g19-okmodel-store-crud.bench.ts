/**
 * G19 — store CRUD on a bare OKModel client (live Postgres).
 *
 * The counterpart of `g08-store-sql.bench.ts`: the same table shape
 * (`id TEXT PRIMARY KEY, n BIGINT, at BIGINT`, same DDL), the same 2,000 rows per
 * phase, one operation at a time on one server, but through an OKModel client
 * instead of `createSqlStoreHandle`. It is the floor a later step compares
 * `fx.store` against.
 *
 *   insert · update (point) · one (by id) · find (20 rows) · page (20 rows, keyset) · mixed (one + update)
 *   tx-one (an update in `tx()`) · tx-two (the `mixed` pair in one `tx()`)
 *
 * Run: OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/g19-okmodel-store-crud.bench.ts --timeout 300000
 * Env: OKE_BENCH_CAL=1 shrinks the phases for a calibration pass.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/bun";

import { newId } from "../kernel/new-id.ts";
import { isolatedPostgres } from "../tables/test-helpers.ts";
import { LIVE_PG } from "./lib/infra.ts";
import { runPhase } from "./lib/phase.ts";
import { DISCLAIMER, HARDWARE, phaseMetrics, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1" && LIVE_PG !== undefined;
const CAL = process.env.OKE_BENCH_CAL === "1";
/** Ops per phase — the size of `g08-store-sql`. */
const OPS = CAL ? 200 : 2_000;
const PAGE = 20;

const rows = table("oke_bench_g19_rows", {
  id: t.text().primaryKey(),
  n: t.bigint({ as: "number" }),
  at: t.bigint({ as: "number" }),
});
const app = schema({ tables: [rows] });

const iso = ENABLED ? await isolatedPostgres(LIVE_PG) : undefined;

describe.skipIf(!ENABLED)("G19 — store CRUD, bare OKModel client", () => {
  let db: ReturnType<typeof connect<typeof app>>;

  beforeAll(async () => {
    const admin = new Bun.SQL(iso!.url, { max: 1 });
    try {
      // The DDL of `g08-store-sql`, so both paths read the same shape.
      await admin.unsafe(`
        CREATE TABLE oke_bench_g19_rows (
          id TEXT PRIMARY KEY,
          n BIGINT NOT NULL DEFAULT 0,
          at BIGINT NOT NULL DEFAULT 0
        )
      `);
    } finally {
      await admin.close();
    }
    db = connect(iso!.url, { schema: app });
    await db.connected;
  }, 20_000);

  afterAll(async () => {
    await db?.close();
  });

  test("insert / update / one / find / page / mixed", async () => {
    const ids = Array.from({ length: OPS }, () => `bench-g19-${newId()}`);
    const metrics: Record<string, number> = {};
    const phase = (label: string, op: (i: number) => Promise<unknown>) =>
      runPhase(metrics, "[G19]", label, OPS, op);
    const table = db.oke_bench_g19_rows;

    await phase("insert", (i) => table.insert({ id: ids[i]!, n: i, at: Date.now() }));
    await phase("update", (i) => table.update({ where: { id: ids[i]! }, set: { n: i + 1 } }));
    await phase("one", async (i) => {
      const row = await table.one({ where: { id: ids[i]! } });
      if (row === undefined) throw new Error(`G19 one: row ${ids[i]} missing`);
    });
    await phase("find", async () => {
      const found = await table.find({ limit: PAGE });
      if (found.length !== PAGE) throw new Error(`G19 find: ${found.length} rows`);
    });
    // Walk the table a page at a time; start over when the cursor runs out.
    let after: string | undefined;
    await phase("page", async () => {
      const page = await table.page({
        orderBy: { id: "asc" },
        limit: PAGE,
        ...(after !== undefined ? { after } : {}),
      });
      expect(page.items.length).toBeGreaterThan(0);
      after = page.next ?? undefined;
    });

    // Read-modify-write pairs, as `g08-store-sql`'s mixed phase.
    const mixed: number[] = [];
    const t0 = performance.now();
    for (let i = 0; i < OPS; i++) {
      const s = performance.now();
      const row = await table.one({ where: { id: ids[i]! } });
      if (row === undefined) throw new Error(`G19 mixed: row ${ids[i]} missing`);
      await table.update({ where: { id: ids[i]! }, set: { n: i + 2 } });
      mixed.push(performance.now() - s);
    }
    Object.assign(metrics, phaseMetrics("mixed", mixed, (performance.now() - t0) / 1000));

    const check = await table.one({ where: { id: ids[OPS - 1]! } });
    expect(Number(check?.n)).toBe(OPS + 1);

    // The same update, and the same pair, inside one transaction each.
    await phase("tx-one", (i) =>
      db.tx((tx) => tx.oke_bench_g19_rows.update({ where: { id: ids[i]! }, set: { n: i + 3 } })),
    );
    await phase("tx-two", (i) =>
      db.tx(async (tx) => {
        const row = await tx.oke_bench_g19_rows.one({ where: { id: ids[i]! } });
        if (row === undefined) throw new Error(`G19 tx-two: row ${ids[i]} missing`);
        await tx.oke_bench_g19_rows.update({ where: { id: ids[i]! }, set: { n: i + 4 } });
      }),
    );

    console.log("[G19] metrics:", JSON.stringify(metrics));
    const path = await writeArtifact({
      group: "G19",
      hardware: HARDWARE,
      disclaimer: DISCLAIMER,
      command:
        "OKE_BENCH=1 OKE_TEST_POSTGRES_URL=$URL bun test ./src/bench/g19-okmodel-store-crud.bench.ts --timeout 300000",
      metrics,
      issues: [],
      fixes: [],
      remeasured: null,
    });
    console.log(`[G19] artifact: ${path}`);
  }, 300_000);
});
