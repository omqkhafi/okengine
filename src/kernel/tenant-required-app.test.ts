/**
 * A request with no tenant, in an app whose tenant is not `required`: touching a
 * tenant table is the caller's mistake, so the answer is the same typed `403`
 * (`tenant_required`) that `required: true` gives. Global tables stay usable, and
 * a bug in the app stays a 500. PGlite always, PostgreSQL when
 * `OKE_TEST_POSTGRES_URL` is set.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, t, table } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { open as openPglite } from "okmodel/pg/pglite";
import { columnTenancy, global } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { resetStores, store } from "../elements/store/declare.ts";
import {
  appLoginFor,
  applyEngineTables,
  engineTablesDir,
  isolatedPostgres,
} from "../tables/test-helpers.ts";
import { oke, type OkeApp, type OkeOptions } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const appSchema = schema({
  tables: [
    table("tasks", { id: t.text().primaryKey() }),
    table("plans", { id: t.text().primaryKey() }, { tenancy: global("plans") }),
  ],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

const ENGINE = { auth: true, tenants: true } as const;
// At the top: its own `afterAll` drops the database after the suite closed it.
const server = await isolatedPostgres();

/** A database with the engine and app tables, and what puts it away. */
async function database(
  driver: "pglite" | "postgres",
): Promise<{ readonly url: string; close(): Promise<void> }> {
  if (driver === "pglite") {
    const copy = await engineTablesDir(ENGINE);
    const applied = await testing(await openPglite({ dataDir: copy.dir }), { schema: appSchema });
    await applied.db.close();
    return { url: copy.dir, close: async () => copy.remove() };
  }
  const own = server!;
  const engine = await applyEngineTables(own.url, ENGINE);
  const app = await testing(openBun({ url: own.url }), { schema: appSchema });
  const login = await appLoginFor(own.url);
  return {
    url: login.url,
    close: async () => {
      await app.close();
      await engine.close();
      await login.drop();
    },
  };
}

const DRIVERS = server === undefined ? (["pglite"] as const) : (["pglite", "postgres"] as const);

describe.each(DRIVERS)("a tenant app called with no tenant (%s)", (driver) => {
  let app: OkeApp;
  let closeDatabase: () => Promise<void>;
  const saved = [process.env.DATABASE_URL, process.env.OKE_PGLITE_URL] as const;

  beforeAll(async () => {
    const made = await database(driver);
    closeDatabase = made.close;
    process.env.DATABASE_URL = made.url;
    process.env.OKE_PGLITE_URL = made.url;
    resetBindings();
    resetFlowSeq();
    resetStores();
    const db = store.sql("app", { schema: appSchema });
    on(
      http.get("/tasks"),
      flow("tasks.list", { do: async (_i, fx) => fx.store(db).tasks.find({ limit: 10 }) }),
    );
    on(
      http.get("/tasks/in-tx"),
      flow("tasks.tx", {
        do: async (_i, fx) => fx.store(db).tx(async (tx) => tx.tasks.find({ limit: 10 })),
      }),
    );
    on(
      http.get("/plans"),
      flow("plans.list", { do: async (_i, fx) => fx.store(db).plans.find({ limit: 10 }) }),
    );
    on(
      http.get("/plans/destructured"),
      flow("plans.destructured", {
        do: async (_i, fx) => {
          const { tasks: _tasks, plans } = fx.store(db);
          return plans.find({ limit: 10 });
        },
      }),
    );
    on(
      http.get("/plans/destructured-in-tx"),
      flow("plans.destructuredTx", {
        do: async (_i, fx) =>
          fx.store(db).tx(async ({ tasks: _tasks, plans }) => plans.find({ limit: 10 })),
      }),
    );
    on(
      http.get("/tasks/destructured"),
      flow("tasks.destructured", {
        do: async (_i, fx) => {
          const { tasks } = fx.store(db);
          return tasks.find({ limit: 10 });
        },
      }),
    );
    on(
      http.get("/bug"),
      flow("bug", {
        do: () => {
          throw new TypeError("boom");
        },
      }),
    );
    app = oke({
      name: "tenant-required",
      stores: [db],
      gate: {
        unguardedHttp: "allow",
        auth: {
          secret: "tenant-required-secret",
          emailAndPassword: { enabled: true },
          tenant: {},
        },
      },
      env: "test",
      startScheduler: false,
      ...(driver === "postgres"
        ? { config: { db: { driver: "bun" }, drivers: { store: { sql: { test: "postgres" } } } } }
        : {}),
    } as OkeOptions);
    await app.boot({
      env: "test",
      startScheduler: false,
      ...(driver === "postgres"
        ? { config: { db: { driver: "bun" }, drivers: { store: { sql: { test: "postgres" } } } } }
        : {}),
    } as never);
  }, 60_000);

  afterAll(async () => {
    const booted = app?.bootResult?.store;
    await app?.stop();
    await booted?.close();
    await closeDatabase?.();
    for (const [key, value] of [
      ["DATABASE_URL", saved[0]],
      ["OKE_PGLITE_URL", saved[1]],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetBindings();
    resetStores();
  });

  const get = async (path: string) => {
    const response = await app.fetch(new Request(`http://localhost${path}`));
    const body = (await response.json()) as {
      data?: unknown;
      error?: { code: string; data?: Record<string, string> };
    };
    return { status: response.status, ...body };
  };

  test.each(["/tasks", "/tasks/in-tx", "/tasks/destructured"])(
    "%s is a 403 tenant_required",
    async (path) => {
      const answer = await get(path);
      expect(answer.status).toBe(403);
      expect(answer.error?.code).toBe("Forbidden");
      expect(answer.error?.data).toMatchObject({ gate: "auth:tenants", reason: "tenant_required" });
    },
  );

  test("a global table is read", async () => {
    const answer = await get("/plans");
    expect(answer.status).toBe(200);
    expect(answer.data).toEqual([]);
  });

  test.each(["/plans/destructured", "/plans/destructured-in-tx"])(
    "%s names the tenant table and reads the global one",
    async (path) => {
      const answer = await get(path);
      expect(answer.status).toBe(200);
      expect(answer.data).toEqual([]);
    },
  );

  test("a bug in the app stays a 500", async () => {
    expect((await get("/bug")).status).toBe(500);
  });
});
