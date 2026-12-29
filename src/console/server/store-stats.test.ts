/**
 * Store SQL engine telemetry — structured errors, lock-text collapse, KPIs.
 */

import { describe, expect, test } from "bun:test";
import {
  assertAdviseQuery,
  classifyPgStatStatementsError,
  computeStatsKpis,
  engineErrorText,
  maskLockActivityQuery,
  PG_STAT_STATEMENTS_NOT_CREATED,
  PG_STAT_STATEMENTS_NOT_PRELOADED,
  PG_STAT_STATEMENTS_UNSUPPORTED,
  queryStoreSqlLocks,
  queryStoreSqlStats,
  STORE_SQL_LOCK_QUERY_REDACTED,
  STORE_SQL_STATS_PII_GAP,
  StoreSqlStatsError,
} from "./store-stats.ts";
import { bookingsRuntime } from "./bookings-store.fixture.ts";

describe("classifyPgStatStatementsError", () => {
  test("PgStatStatementsNotPreloaded is structured — not a generic 500", () => {
    const err = classifyPgStatStatementsError(
      new Error("pg_stat_statements must be loaded via shared_preload_libraries"),
    );
    expect(err).toBeInstanceOf(StoreSqlStatsError);
    expect(err.code).toBe(PG_STAT_STATEMENTS_NOT_PRELOADED);
    expect(err.code).not.toBe("StoreNotFound");
  });

  test("must be preloaded wording maps to the same code", () => {
    expect(
      classifyPgStatStatementsError(new Error('extension "pg_stat_statements" must be preloaded'))
        .code,
    ).toBe(PG_STAT_STATEMENTS_NOT_PRELOADED);
  });

  test("Cockroach unimplemented is unsupported", () => {
    expect(
      classifyPgStatStatementsError(
        new Error('unimplemented: extension "pg_stat_statements" is not yet supported'),
      ).code,
    ).toBe(PG_STAT_STATEMENTS_UNSUPPORTED);
  });

  test("missing relation is not-created", () => {
    expect(
      classifyPgStatStatementsError(new Error('relation "pg_stat_statements" does not exist')).code,
    ).toBe(PG_STAT_STATEMENTS_NOT_CREATED);
  });

  test("a missing extension says who creates it, with the statement", () => {
    const err = classifyPgStatStatementsError({
      message: 'relation "pg_stat_statements" does not exist',
      code: "42P01",
    });
    expect(err.code).toBe(PG_STAT_STATEMENTS_NOT_CREATED);
    expect(err.message).toBe(
      "pg_stat_statements is not installed in this database. A database administrator creates it: CREATE EXTENSION IF NOT EXISTS pg_stat_statements;",
    );
  });

  test("SQLSTATE 42P01 on errno is not-created", () => {
    expect(
      classifyPgStatStatementsError({
        name: "PostgresError",
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "42P01",
        message: "",
      }).code,
    ).toBe(PG_STAT_STATEMENTS_NOT_CREATED);
  });

  test("a thrown DatabaseError flow failure with sqlstate 42P01 is not-created", () => {
    const err = classifyPgStatStatementsError({
      data: null,
      error: { code: "DatabaseError", data: { reason: "unknown", sqlstate: "42P01" } },
    });
    expect(err.code).toBe(PG_STAT_STATEMENTS_NOT_CREATED);
    expect(err.message).not.toBe("[object Object]");
    expect(err.message.length).toBeGreaterThan(0);
  });

  test("plain object with only a code does not stringify the object", () => {
    const err = classifyPgStatStatementsError({ code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    expect(err.code).toBe(PG_STAT_STATEMENTS_UNSUPPORTED);
    expect(err.message).toBe("ERR_POSTGRES_CONNECTION_CLOSED");
    expect(engineErrorText({})).toBe("");
  });

  test("preload wording on a plain object stays not-preloaded", () => {
    expect(
      classifyPgStatStatementsError({
        message: "pg_stat_statements must be loaded via shared_preload_libraries",
      }).code,
    ).toBe(PG_STAT_STATEMENTS_NOT_PRELOADED);
  });
});

describe("maskLockActivityQuery", () => {
  test("collapses live activity text by default", () => {
    expect(maskLockActivityQuery("update orders set email = 'a@oke.com'", false)).toBe(
      STORE_SQL_LOCK_QUERY_REDACTED,
    );
  });

  test("reveal returns the live query (audited path)", () => {
    const sql = "update orders set email = 'a@oke.com'";
    expect(maskLockActivityQuery(sql, true)).toBe(sql);
  });

  test("null stays null", () => {
    expect(maskLockActivityQuery(null, false)).toBeNull();
    expect(maskLockActivityQuery(null, true)).toBeNull();
  });
});

describe("computeStatsKpis", () => {
  test("slow / cache hit / avg rows from statement rows", () => {
    const kpis = computeStatsKpis([
      {
        queryid: "1",
        query: "SELECT $1",
        calls: 10,
        totalExecMs: 2000,
        meanExecMs: 200,
        minExecMs: 10,
        maxExecMs: 400,
        rows: 50,
        sharedBlksHit: 90,
        sharedBlksRead: 10,
        cacheHitRate: 0.9,
      },
      {
        queryid: "2",
        query: "SELECT 1",
        calls: 10,
        totalExecMs: 50,
        meanExecMs: 5,
        minExecMs: 1,
        maxExecMs: 9,
        rows: 10,
        sharedBlksHit: 10,
        sharedBlksRead: 0,
        cacheHitRate: 1,
      },
    ]);
    expect(kpis.slowQueries).toBe(1);
    expect(kpis.cacheHitRate).toBeCloseTo(0.91, 2);
    expect(kpis.avgRowsPerCall).toBe(3);
  });
});

describe("queryStoreSqlStats / locks on PGlite", () => {
  test("say they need PostgreSQL", async () => {
    const { runtime, close } = await bookingsRuntime();
    for (const read of [queryStoreSqlStats, queryStoreSqlLocks]) {
      const error = await read(runtime, "sql:db").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(StoreSqlStatsError);
      expect((error as StoreSqlStatsError).code).toBe(PG_STAT_STATEMENTS_UNSUPPORTED);
      expect((error as StoreSqlStatsError).message).toContain("need PostgreSQL");
    }
    await close();
  }, 30_000);
});

describe("StoreSqlStatsQueryTextGap", () => {
  test("limitation name is stable for docs and UI", () => {
    expect(STORE_SQL_STATS_PII_GAP).toBe("StoreSqlStatsQueryTextGap");
  });
});

describe("assertAdviseQuery", () => {
  test("strips a trailing semicolon", () => {
    expect(assertAdviseQuery("SELECT id FROM bookings;")).toBe("SELECT id FROM bookings");
  });

  test("rejects a second statement", () => {
    expect(() => assertAdviseQuery("SELECT 1; DROP TABLE bookings")).toThrow(StoreSqlStatsError);
    try {
      assertAdviseQuery("SELECT 1; DROP TABLE bookings");
    } catch (err) {
      expect((err as StoreSqlStatsError).code).toBe(PG_STAT_STATEMENTS_NOT_CREATED);
    }
  });
});
