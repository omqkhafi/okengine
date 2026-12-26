/**
 * The default retry filter and database errors: a kind that answers the same way every time
 * runs the work once, so the side effects before it happen once. The table lists every
 * OKModel kind, so a new one fails here until somebody decides.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { ERROR_KINDS, OkmError, type ErrorKind } from "okmodel";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { z } from "zod";
import { resetStores, store } from "../elements/store/declare.ts";
import { createTestApp, type TestApp } from "../test/create-test-app.ts";
import { okeTables } from "../tables/index.ts";
import { oke } from "./app.ts";
import { defaultRetryWhen, fxRetry, type FxRetryOptions } from "./concurrency.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

/** Times a thunk that always throws runs under `retries: 2`: 1 stops at once, 3 retries. */
const RUNS: Record<ErrorKind, 1 | 3> = {
  invalid: 1,
  not_null: 1,
  check: 1,
  foreign_key: 1,
  unique: 1,
  exclusion: 1,
  not_unique: 1,
  schema_drift: 1,
  read_only: 1,
  forbidden: 1,
  outcome_unknown: 1,
  conflict: 3,
  not_found: 3,
  serialization: 3,
  deadlock: 3,
  lock_timeout: 3,
  timeout: 3,
  cancelled: 3,
  unavailable: 3,
  driver: 3,
};

const okm = (kind: ErrorKind, cause?: unknown) =>
  new OkmError("OKM1000", "database error", { kind, cause });

async function runs(error: unknown, opts: FxRetryOptions = {}): Promise<number> {
  let calls = 0;
  await expect(
    fxRetry(
      () => {
        calls += 1;
        throw error;
      },
      { retries: 2, delay: 0, ...opts },
    ),
  ).rejects.toBe(error);
  return calls;
}

describe("default retry filter — OKModel kinds", () => {
  test("every kind OKModel has is decided here", () => {
    expect(Object.keys(RUNS).sort()).toEqual([...ERROR_KINDS].sort());
  });

  for (const kind of ERROR_KINDS) {
    test(`${kind} runs ${RUNS[kind]}x, bare and as a cause`, async () => {
      expect(await runs(okm(kind))).toBe(RUNS[kind]);
      expect(await runs(new Error("wrapped", { cause: okm(kind) }))).toBe(RUNS[kind]);
    });
  }

  test("an error that is not from OKModel is retried", async () => {
    expect(await runs(new Error("unique"))).toBe(3);
    expect(await runs({ kind: "unique" })).toBe(3);
  });

  test("the nearest OKModel error in the chain decides", async () => {
    const outer = new OkmError("OKM1000", "outer", { kind: "driver", cause: okm("unique") });
    expect(await runs(outer)).toBe(3);
  });

  test("a custom `when` opts a permanent kind back in", async () => {
    expect(await runs(okm("unique"), { when: () => true })).toBe(3);
  });
});

const users = table(
  "users",
  { id: t.identity(), email: t.text().unique() },
  { tenancy: global("shared") },
);
const appSchema = schema({
  tables: [...okeTables, users],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});

describe("flow retry on a real database", () => {
  let harness: TestApp | undefined;

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
    resetBindings();
    resetFlowSeq();
    resetStores();
  });

  /** `POST /users` inserts `email(run)`; `runs` counts how often `do` started. */
  async function boot(email: (run: number) => string, retry: FxRetryOptions) {
    resetBindings();
    resetFlowSeq();
    resetStores();
    const db = store.sql("db", { schema: appSchema });
    const seen = { runs: 0 };
    on(
      http.post("/users", { out: z.object({ email: z.string() }) }),
      flow("users.create", {
        effects: { writes: ["sql:db"] },
        retry,
        do: async (_input, fx) => {
          seen.runs += 1;
          const row = await fx.store(db).users.insert({ email: email(seen.runs) });
          return { email: row.email };
        },
      }),
    );
    const app = oke({
      name: "retry-database-errors",
      stores: [db],
      gate: { unguardedHttp: "allow" },
      env: "test",
      startScheduler: false,
    });
    harness = await createTestApp(app, { capability: "open" });
    const insert = () => app.fetch(new Request("http://localhost/users", { method: "POST" }));
    return { seen, insert };
  }

  const retry = { retries: 2, delay: 1 } satisfies FxRetryOptions;

  test("a duplicate insert runs once and answers 409 Conflict", async () => {
    const { seen, insert } = await boot(() => "a@example.com", retry);
    expect((await insert()).status).toBe(200);
    seen.runs = 0;

    const duplicate = await insert();
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: "Conflict" } });
    expect(seen.runs).toBe(1);
  }, 60_000);

  test("its own `when` for unique takes the new value on the second try", async () => {
    const { seen, insert } = await boot((run) => (run < 3 ? "taken" : "free"), {
      ...retry,
      when: (err) => (err instanceof OkmError && err.kind === "unique") || defaultRetryWhen(err),
    });
    expect((await insert()).status).toBe(200);
    seen.runs = 1;

    const second = await insert();
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ data: { email: "free" } });
    expect(seen.runs).toBe(3);
  }, 60_000);

  test("a serialization failure still runs 3 times", async () => {
    const { seen, insert } = await boot(() => {
      // The driver error OKModel keeps as `cause`: its SQLSTATE picks the 503.
      throw okm("serialization", { code: "40001" });
    }, retry);
    expect((await insert()).status).toBe(503);
    expect(seen.runs).toBe(3);
  }, 60_000);
});
