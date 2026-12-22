/**
 * The incremental `runs` table answers exactly as a table rebuilt from every
 * event would — same columns, same types, same printed values — and says
 * when it had to rebuild.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { duckIdent, duckLiteral, duckQuery, openDuckDB, type DuckSession } from "./duckdb.ts";
import { wideEventToRow } from "./parquet.ts";
import { createRunsTable, materialiseRunsTable } from "./runs-table.ts";
import type { WideEvent } from "./types.ts";

function event(id: string, over: Record<string, unknown> = {}): WideEvent {
  return {
    id,
    flow: "f",
    trigger: "internal",
    plane: "user",
    gates: [],
    cache: "none",
    effects: [],
    logs: [],
    durationMs: 1,
    startedAt: 1,
    endedAt: 2,
    dimensions: { flow: "f" },
    error: null,
    ...over,
  } as unknown as WideEvent;
}

const SNAPSHOT = "SELECT * FROM runs";
const COLUMNS = "SELECT column_name, column_type FROM (DESCRIBE runs)";

describe("incremental runs table", () => {
  let session: DuckSession;
  let reference: DuckSession;
  beforeAll(async () => {
    session = await openDuckDB();
    reference = await openDuckDB();
  });
  afterAll(() => {
    session.close();
    reference.close();
  });

  /** Sync the table, then compare it with a from-scratch build of the same events. */
  async function expectSameAsRebuild(
    table: ReturnType<typeof createRunsTable>,
    events: WideEvent[],
  ) {
    const took = await table.sync(events);
    await materialiseRunsTable(reference.conn, events);
    const [mine, theirs] = await Promise.all([
      duckQuery(session.conn, SNAPSHOT),
      duckQuery(reference.conn, SNAPSHOT),
    ]);
    expect(mine).toEqual(theirs);
    expect(await duckQuery(session.conn, COLUMNS)).toEqual(
      await duckQuery(reference.conn, COLUMNS),
    );
    return took;
  }

  test("appends only the new events when nothing changes the columns' types", async () => {
    const table = createRunsTable(session.conn);
    const events = [event("a"), event("b", { durationMs: 2 })];
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    for (let i = 0; i < 5; i++) {
      events.push(event(`n${i}`, { durationMs: i + 3, startedAt: 10 + i }));
      expect(await expectSameAsRebuild(table, events)).toBe("appended");
    }
    expect(await expectSameAsRebuild(table, events)).toBe("same");
  });

  test("a value that would widen or round a column rebuilds, and the result is the rebuild's", async () => {
    const table = createRunsTable(session.conn);
    const events = [event("a", { durationMs: 3.4567 }), event("b", { durationMs: 12 })];
    await expectSameAsRebuild(table, events);
    // Fits the DECIMAL scale already held: an insert, printed as the rebuild prints it.
    events.push(event("c", { durationMs: 1.5 }));
    expect(await expectSameAsRebuild(table, events)).toBe("appended");
    // Five fractional digits would round into a scale-4 column.
    events.push(event("d", { durationMs: 0.12345 }));
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    // A whole column that held small integers meets a fraction, then a value past 32 bits.
    events.push(event("e", { startedAt: 1.5 }));
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    events.push(event("f", { endedAt: 5_000_000_000 }));
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    events.push(event("g", { endedAt: 6_000_000_000 }));
    expect(await expectSameAsRebuild(table, events)).toBe("appended");
  });

  test("a new column, a type change in a column, or a shrinking history rebuilds", async () => {
    const table = createRunsTable(session.conn);
    const events = [event("a"), event("b")];
    await expectSameAsRebuild(table, events);
    events.push(event("c", { dimensions: { flow: "f", region: "eu" } }));
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    // `flow` is text in the table; a number there is not an append.
    events.push(event("d", { flow: 7 }));
    // A history the rebuild itself cannot type fails loudly, and leaves nothing stale behind.
    await expect(table.sync(events)).rejects.toThrow();
    events.pop();
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
    // Fewer events than held (the source lost rows): rebuilt, nothing stale.
    expect(await expectSameAsRebuild(table, events.slice(0, 1))).toBe("rebuilt");
  });

  test("invalidate forces the next sync to rebuild", async () => {
    const table = createRunsTable(session.conn);
    const events = [event("a"), event("b")];
    await expectSameAsRebuild(table, events);
    await session.conn.run("DELETE FROM runs");
    table.invalidate();
    expect(await expectSameAsRebuild(table, events)).toBe("rebuilt");
  });

  test("a randomised history always matches a rebuild", async () => {
    const table = createRunsTable(session.conn);
    const events: WideEvent[] = [];
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2_147_483_647) / 2_147_483_647;
    for (let i = 0; i < 60; i++) {
      const pick = next();
      const durationMs =
        pick < 0.4
          ? Math.floor(next() * 50)
          : pick < 0.8
            ? Math.round(next() * 1e4) / 1e2
            : next() * 7;
      events.push(
        event(`r${i}`, {
          durationMs,
          startedAt: next() < 0.9 ? i : i * 3_000_000_000,
          dimensions: next() < 0.9 ? { flow: "f" } : { flow: "f", [`k${i % 3}`]: `s${i}` },
          error: next() < 0.2 ? { message: `m${i}` } : null,
        }),
      );
      await expectSameAsRebuild(table, events);
    }
  });
});

describe("bulk load", () => {
  /** The table `VALUES` alone builds: the types and values the bulk load must reproduce. */
  async function literalBuild(session: DuckSession, events: readonly WideEvent[]) {
    const rows = events.map(wideEventToRow);
    const cols = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const values = rows
      .map((row) => `(${cols.map((c) => duckLiteral(row[c] ?? null)).join(", ")})`)
      .join(", ");
    await session.conn.run(
      `CREATE TABLE runs AS SELECT * FROM (VALUES ${values}) AS t(${cols.map(duckIdent).join(", ")})`,
    );
  }

  const cases: Record<string, readonly number[]> = {
    "32-bit integers": [0, -1, 2_147_483_647],
    "64-bit integers": [1, -2_147_483_648, 1_700_000_000_000],
    decimals: [0.25, 100, -0.5, 1.125, 99.5],
    "a decimal beside a large integer": [0.000001, 1_700_000_000_000.25, 7],
    "exponent forms": [1e-7, 0.5, 1e21],
    "non-finite": [Number.NaN, Number.POSITIVE_INFINITY, 3],
  };

  for (const [name, numbers] of Object.entries(cases)) {
    test(`types and values match the literal build: ${name}`, async () => {
      const events = numbers.map((n, i) =>
        event(`e${i}`, {
          cost: n,
          tenant: i === 0 ? null : "it's",
          dimensions: { flow: "f", flag: i % 2 === 0, ...(i > 0 ? { n } : {}) },
        }),
      );
      const mine = await openDuckDB();
      const theirs = await openDuckDB();
      try {
        await materialiseRunsTable(mine.conn, events);
        await literalBuild(theirs, events);
        for (const sql of [COLUMNS, SNAPSHOT]) {
          expect(await duckQuery(mine.conn, sql)).toEqual(await duckQuery(theirs.conn, sql));
        }
      } finally {
        mine.close();
        theirs.close();
      }
    });
  }
});
