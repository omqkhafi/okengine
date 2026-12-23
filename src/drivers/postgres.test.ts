/**
 * Postgres placeholder conversion + shared pool lifecycle.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { withAbortSignal } from "../kernel/abort-scope.ts";
import {
  closeSharedPostgresClients,
  connectPostgres,
  isPostgresConnectionNoise,
  isSharedPostgresPaused,
  pauseSharedPostgresClients,
  PostgresDriverError,
  type PostgresClientLike,
  type PostgresQuery,
  resumeSharedPostgresClients,
  SharedPostgresPausedError,
  sharedPostgresClient,
  toPostgresParams,
} from "./postgres.ts";
import { connectPglite } from "./pglite.ts";
import { fromPostgresParams } from "./postgres-params.ts";

afterEach(async () => {
  resumeSharedPostgresClients();
  await closeSharedPostgresClients();
});

describe("toPostgresParams", () => {
  test("rewrites ? only when values are bound", () => {
    expect(toPostgresParams("SELECT * FROM t WHERE id = ?", ["a"])).toBe(
      "SELECT * FROM t WHERE id = $1",
    );
    expect(toPostgresParams("INSERT INTO t (a, b) VALUES (?, ?)", [1, 2])).toBe(
      "INSERT INTO t (a, b) VALUES ($1, $2)",
    );
  });

  test.each([
    ["a string literal", "'why? it''s ?'"],
    ["an E string", "E'a\\'? b''?' "],
    ["a lowercase e string", "e'\\\\' || e'\\'?'"],
    ["a dollar-quoted body", "$$ ? ' $$"],
    ["a tagged dollar-quoted body", "$q$ ? $$ ? $q$"],
    ["a quoted identifier", '"a?""b?"'],
    ["a line comment", "1 -- ? '\n"],
    ["a nested block comment", "1 /* ? /* ? */ ? ' */"],
  ])("skips %s", (_name, skipped) => {
    expect(toPostgresParams(`SELECT ${skipped}, ? AS v`, [1])).toBe(`SELECT ${skipped}, $1 AS v`);
  });

  test("an identifier ending in E or holding $ does not open a special string", () => {
    expect(toPostgresParams("SELECT type'\\', a$b$, ?", [1])).toBe("SELECT type'\\', a$b$, $1");
  });

  test("keeps the ?| ?& @? operators and turns ?? into ?", () => {
    expect(
      toPostgresParams("d ?| ? AND d ?& ? AND d @? '$.a' AND d ?? 'k' AND e = ?", [1, 2, 3]),
    ).toBe("d ?| $1 AND d ?& $2 AND d @? '$.a' AND d ? 'k' AND e = $3");
    expect(toPostgresParams("d ?? 'k??'")).toBe("d ? 'k??'");
  });

  test("a placeholder glued to ||, &&, <@ or @@ is still a placeholder", () => {
    expect(toPostgresParams("?||'%', ?&&tags, a<@?, t@@?", [1, 2, 3, 4])).toBe(
      "$1||'%', $2&&tags, a<@$3, t@@$4",
    );
  });

  test("mixes literals and placeholders without shifting", () => {
    expect(
      toPostgresParams("UPDATE t SET a = 'x?', b = ? -- ?\nWHERE \"c?\" = ?", ["b", "c"]),
    ).toBe("UPDATE t SET a = 'x?', b = $1 -- ?\nWHERE \"c?\" = $2");
  });

  test("throws OKE1120 on a count mismatch or mixed styles", () => {
    for (const [sql, values] of [
      ["d ? 'k' AND e = ?", [1]],
      ["a = ? AND b = ?", [1]],
      ["a = ?", [1, 2]],
      ["a = $1 AND b = ?", [1]],
    ] as const) {
      expect(() => toPostgresParams(sql, values)).toThrow(expect.objectContaining({ code: 1120 }));
    }
  });

  test("leaves $n SQL with values alone", () => {
    const sql = "SELECT '?' WHERE id = $1";
    expect(toPostgresParams(sql, [1])).toBe(sql);
  });

  test("leaves jsonb ? operators unchanged when there are no values", () => {
    const sql = "SELECT current_setting('oke.scopes', true)::jsonb ? p_scope";
    expect(toPostgresParams(sql)).toBe(sql);
    expect(toPostgresParams(sql, [])).toBe(sql);
  });
});

describe("fromPostgresParams", () => {
  test.each([
    ["a string", "'costs $1'"],
    ["an E string", String.raw`E'\' $1'`],
    ["a dollar-quoted body", "$tag$ $1 $tag$"],
    ["a quoted identifier", '"$1"'],
    ["a line comment", "1 -- $1\n"],
    ["a block comment", "1 /* $1 /* $2 */ $3 */"],
  ])("leaves $1 in %s alone", (_name, skipped) => {
    expect(fromPostgresParams(`SELECT ${skipped}, $1 AS v`, ["x"])).toEqual({
      sql: `SELECT ${skipped}, ? AS v`,
      params: ["x"],
    });
  });

  test("repeats a reused value and follows out-of-order numbers", () => {
    expect(fromPostgresParams("SELECT $2, $1, $2", ["a", "b"])).toEqual({
      sql: "SELECT ?, ?, ?",
      params: ["b", "a", "b"],
    });
  });

  test("returns SQL with no $n as written", () => {
    const sql = "SELECT '$1', a$1 FROM t WHERE id = ?";
    expect(fromPostgresParams(sql, ["a"])).toEqual({ sql, params: ["a"] });
  });

  test.each([
    ["SELECT $2", ["a"]],
    ["SELECT $0", ["a"]],
    ["SELECT $1", []],
    ["SELECT $1, ?", ["a"]],
  ])("OKE1120 for %s with %p", (sql, values) => {
    expect(() => fromPostgresParams(sql, values)).toThrow(expect.objectContaining({ code: 1120 }));
  });
});

describe("closeSharedPostgresClients", () => {
  test("a different max is a different pool on the same URL", () => {
    const url = "postgres://127.0.0.1:9/oke-pool-max-shared-test";
    const small = sharedPostgresClient(url, 8);
    const large = sharedPostgresClient(url, 20);
    expect(large).not.toBe(small);
    expect(sharedPostgresClient(url, 20)).toBe(large);
    expect(sharedPostgresClient(url)).toBe(small);
  });

  test("drops cached pools so the next checkout is a new client", async () => {
    const url = "postgres://127.0.0.1:9/oke-close-shared-test";
    const first = sharedPostgresClient(url);
    expect(sharedPostgresClient(url)).toBe(first);
    await closeSharedPostgresClients();
    const second = sharedPostgresClient(url);
    expect(second).not.toBe(first);
  });

  test("holder close is a no-op so seed stop cannot leave a dead cached pool", async () => {
    const url = "postgres://127.0.0.1:9/oke-holder-close-shared-test";
    const first = sharedPostgresClient(url);
    await first.close?.({ timeout: 1 });
    // Same live pool — journal/instances close during in-process seed must not
    // tear Bun.SQL while the map still hands out this client.
    expect(sharedPostgresClient(url)).toBe(first);
    await expect(first.close?.({ timeout: 1 })).resolves.toBeUndefined();
  });
});

describe("pauseSharedPostgresClients", () => {
  test("blocks new pools and fails soft on existing wrappers", async () => {
    const url = "postgres://127.0.0.1:9/oke-pause-shared-test";
    const sql = await connectPostgres({ url });
    const held = sharedPostgresClient(url);
    await pauseSharedPostgresClients();
    expect(isSharedPostgresPaused()).toBe(true);
    expect(() => sharedPostgresClient(url)).toThrow(SharedPostgresPausedError);
    await expect(sql.query("SELECT 1")).rejects.toBeInstanceOf(SharedPostgresPausedError);
    // Fleet wrappers (journal / clock / instances) call .unsafe on the held client.
    expect(() => held.unsafe("SELECT 1")).toThrow(SharedPostgresPausedError);
    resumeSharedPostgresClients();
    expect(isSharedPostgresPaused()).toBe(false);
    const next = sharedPostgresClient(url);
    expect(next).toBeDefined();
  });

  test("isPostgresConnectionNoise matches Bun close / refuse codes", () => {
    expect(
      isPostgresConnectionNoise({
        code: "ERR_POSTGRES_CONNECTION_CLOSED",
        message: "Connection closed",
      }),
    ).toBe(true);
    expect(
      isPostgresConnectionNoise({
        code: "ERR_POSTGRES_CONNECTION_REFUSED",
        message: "Failed to connect",
      }),
    ).toBe(true);
    expect(isPostgresConnectionNoise(new SharedPostgresPausedError())).toBe(true);
    expect(isPostgresConnectionNoise(new Error("relation missing"))).toBe(false);
  });
});

describe("PostgresDriverError", () => {
  test("a non-Error rejection copies SQLSTATE fields and sets cause", async () => {
    const cause = {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "23505",
      constraint: "users_pkey",
      table: "users",
      column: "id",
      message: "duplicate key",
    };
    const conn = await connectPostgres({
      client: {
        async unsafe() {
          throw cause;
        },
      },
    });
    let caught: unknown;
    try {
      await conn.query("SELECT 1");
    } catch (err) {
      caught = err;
    } finally {
      await conn.close();
    }
    expect(caught).toBeInstanceOf(PostgresDriverError);
    const wrapped = caught as PostgresDriverError;
    expect(wrapped.code).toBe("ERR_POSTGRES_SERVER_ERROR");
    expect(wrapped.errno).toBe("23505");
    expect(wrapped.constraint).toBe("users_pkey");
    expect(wrapped.table).toBe("users");
    expect(wrapped.column).toBe("id");
    expect(wrapped.cause).toBe(cause);
  });

  test("an Error rejection is rethrown unchanged", async () => {
    const original = Object.assign(new Error("duplicate key"), {
      code: "23505",
      errno: "23505",
    });
    const conn = await connectPostgres({
      client: {
        async unsafe() {
          throw original;
        },
      },
    });
    let caught: unknown;
    try {
      await conn.query("SELECT 1");
    } catch (err) {
      caught = err;
    } finally {
      await conn.close();
    }
    expect(caught).toBe(original);
  });
});

/** A query that stays pending until `cancel()`, like Bun.SQL's `pg_sleep` case. */
function pendingQuery(log: string[], sql: string, how: "sent" | "unsent"): PostgresQuery {
  let reject!: (err: unknown) => void;
  const promise = new Promise<never>((_, rej) => {
    reject = rej;
  });
  return Object.assign(promise, {
    cancel() {
      log.push(`cancel ${sql}`);
      reject(
        how === "sent"
          ? Object.assign(new Error("canceling statement due to user request"), {
              code: "ERR_POSTGRES_SERVER_ERROR",
              errno: "57014",
            })
          : Object.assign(new Error("Query cancelled"), { code: "ERR_POSTGRES_QUERY_CANCELLED" }),
      );
    },
  }) as unknown as PostgresQuery;
}

function cancellableClient(log: string[], how: "sent" | "unsent" = "sent"): PostgresClientLike {
  const client: PostgresClientLike = {
    unsafe(sql) {
      log.push(`unsafe ${sql}`);
      if (/pg_sleep/.test(sql)) return pendingQuery(log, sql, how);
      return Promise.resolve(Object.assign([{ ok: 1 }], { count: 1 })) as unknown as PostgresQuery;
    },
    async reserve() {
      return Object.assign(client, { release: () => log.push("release") });
    },
  };
  return client;
}

describe("a request abort cancels the running statement", () => {
  test("abort while the statement runs: cancel() once, AbortError to the caller", async () => {
    const log: string[] = [];
    const conn = await connectPostgres({ client: cancellableClient(log) });
    const ac = new AbortController();
    const running = withAbortSignal(ac.signal, () => conn.query("SELECT pg_sleep(30)"));
    ac.abort(new Error("client went away"));
    const err = await running.catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(log.filter((l) => l.startsWith("cancel"))).toEqual(["cancel SELECT pg_sleep(30)"]);
  });

  test("a signal that is already aborted cancels before the statement is sent", async () => {
    const log: string[] = [];
    const conn = await connectPostgres({ client: cancellableClient(log, "unsent") });
    const err = await withAbortSignal(AbortSignal.abort(), () =>
      conn.exec("SELECT pg_sleep(30)"),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
  });

  test("no abort: the rows come back and nothing is cancelled", async () => {
    const log: string[] = [];
    const conn = await connectPostgres({ client: cancellableClient(log) });
    const ac = new AbortController();
    const rows = await withAbortSignal(ac.signal, () => conn.query("SELECT 1"));
    expect(rows).toEqual([{ ok: 1 }]);
    ac.abort();
    expect(log.some((l) => l.startsWith("cancel"))).toBe(false);
  });

  test("outside any scope a statement is never cancelled", async () => {
    const log: string[] = [];
    const conn = await connectPostgres({ client: cancellableClient(log) });
    expect(await conn.query("SELECT 1")).toEqual([{ ok: 1 }]);
    expect(log).toEqual(["unsafe SELECT 1"]);
  });

  test("ROLLBACK still runs after an abort cancelled the statement inside a transaction", async () => {
    const log: string[] = [];
    const conn = await connectPostgres({ client: cancellableClient(log) });
    const ac = new AbortController();
    const err = await withAbortSignal(ac.signal, () =>
      conn.transaction!(async (tx) => {
        const running = tx.query("SELECT pg_sleep(30)");
        ac.abort();
        return running;
      }),
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(log).toContain("unsafe ROLLBACK");
    expect(log).not.toContain("cancel ROLLBACK");
    expect(log.at(-1)).toBe("release");
  });
});

const LIVE_URL = process.env.OKE_TEST_POSTGRES_URL;

describe.skipIf(LIVE_URL === undefined)("query cancel on a live Postgres", () => {
  test("an abort stops the server-side statement and the pool stays usable", async () => {
    const conn = await connectPostgres({ url: LIVE_URL!, pool: { max: 2 } });
    const ac = new AbortController();
    const started = performance.now();
    const running = withAbortSignal(ac.signal, () => conn.query("SELECT pg_sleep(30)"));
    setTimeout(() => ac.abort(), 100);
    const err = await running.catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(performance.now() - started).toBeLessThan(5_000);
    const [active] = await conn.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(30)%' AND state = 'active'",
    );
    expect(active?.n).toBe(0);
    expect(await conn.query("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
  });
});

describe("placeholders on PGlite", () => {
  test("a jsonb operator, a string with ? and bound values round-trip together", async () => {
    const db = await connectPglite({ url: "memory://" });
    try {
      const rows = await db.query(
        `SELECT 'why?' AS q, ?::jsonb ?| array['a'] AS has_any, ?::jsonb ?? 'b' AS has_b, ?::text AS v`,
        ['{"a":1}', '{"b":2}', "z"],
      );
      expect(rows).toEqual([{ q: "why?", has_any: true, has_b: true, v: "z" }]);
      await db.exec(`SELECT '{"a":1}'::jsonb ?? 'a'`);
    } finally {
      await db.close();
    }
  });
});
