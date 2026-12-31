/**
 * `changed()` on a tenant table under `rlsTenancy`, on real PostgreSQL with the
 * starter's logins (`OKE_TEST_POSTGRES_URL`, an admin login; skipped without one).
 *
 * The feed reads and queues through `unscoped()`, which refuses raw writes there
 * (OKM1701), so the job must be a typed insert. Each job then runs inside the
 * tenant of the row that changed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { rlsTenancy } from "okmodel/tenancy";

import { postgresDriver } from "../drivers/postgres.ts";
import { sql } from "../elements/store/declare.ts";
import { createStoreRuntime } from "../elements/store/runtime.ts";
import { okeSession } from "../elements/store/session.ts";
import { okeAuthTables, okeTables, okeTenantTables } from "../tables/index.ts";
import { OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { oke } from "./app.ts";
import type { CdcPayload } from "./cdc-payload.ts";
import { flow, type AnyFlowDef } from "./flow.ts";
import type { Binding } from "./on.ts";
import { signedPostgres, type SignedPostgres } from "./signed-db.fixture.ts";

const KEY = "cdc-rls-context-key-0123456789abcdefghijklm";

const docs = table(
  "docs",
  { id: t.text().primaryKey(), body: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);

const appSchema = (key: string) =>
  schema({
    tables: [...okeTables, ...okeAuthTables, ...okeTenantTables, docs],
    tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
    session: okeSession({ keys: [key] }),
  });

// `okm` imports the schema module in a child process, so it is this file's own schema again.
const SCHEMA_SOURCE = `import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { rlsTenancy } from "okmodel/tenancy";
import { okeSession } from ${JSON.stringify(new URL("../elements/store/session.ts", import.meta.url).pathname)};
import { okeAuthTables, okeTables, okeTenantTables } from ${JSON.stringify(new URL("../tables/index.ts", import.meta.url).pathname)};
const docs = table(
  "docs",
  { id: t.text().primaryKey(), body: t.text() },
  { watch: watch({ feed: { keep: "1d" } }) },
);
export const appSchema = schema({
  tables: [...okeTables, ...okeAuthTables, ...okeTenantTables, docs],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session: okeSession({ keys: [process.env.OKE_CONTEXT_KEY!] }),
});
`;

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("changed() under rlsTenancy", () => {
  let database: SignedPostgres;
  let admin: Bun.SQL;
  let host: ReturnType<typeof oke> | undefined;
  /** One entry per run of the Flow: the changed row, and every row the Flow could read. */
  const runs: { readonly changed: unknown; readonly read: string[] }[] = [];

  beforeAll(async () => {
    database = await signedPostgres(OKE_TEST_POSTGRES_URL!, SCHEMA_SOURCE, {
      OKE_CONTEXT_KEY: KEY,
    });
    admin = new Bun.SQL(database.adminUrl, { max: 1 });
    const app = sql("app", { schema: appSchema(KEY) });
    const watcher = flow("docs.watch", {
      effects: { reads: ["sql:app"] },
      do: async (change: CdcPayload, fx) => {
        const client = fx.store(app) as unknown as {
          docs: { find(options: object): Promise<{ id: string }[]> };
        };
        const rows = await client.docs.find({ orderBy: { id: "asc" }, limit: 10 });
        runs.push({ changed: change.key["id"], read: rows.map((row) => row.id) });
      },
    });
    const bindings: Binding[] = [
      { trigger: { kind: "cdc", table: "docs", store: "app" }, flow: watcher as AnyFlowDef },
    ];
    host = oke({
      name: "cdc-rls",
      env: "test",
      autoBoot: false,
      startScheduler: false,
      stores: [app],
      bindings,
      gate: { auth: { tenant: true } },
      config: { drivers: { signal: { test: "postgres" } } },
      elements: {
        store: createStoreRuntime({
          drivers: { sql: postgresDriver },
          sql: { app: { name: "app", primary: { url: database.urls.app } } },
          modelAdapter: "bun",
        }),
      },
    });
    await host.boot();
  }, 120_000);

  afterAll(async () => {
    await host?.stop();
    await admin?.close();
    await database?.drop();
  });

  test("the Flow runs once per tenant and reads only that tenant's rows", async () => {
    await admin.unsafe(`INSERT INTO docs (id, "tenantId", body) VALUES ('a-1', 'a', 'x')`);
    await admin.unsafe(`INSERT INTO docs (id, "tenantId", body) VALUES ('b-1', 'b', 'y')`);
    const deadline = Date.now() + 8_000;
    while (runs.length < 2 && Date.now() < deadline) await Bun.sleep(20);
    await Bun.sleep(300);
    expect(runs.toSorted((a, b) => String(a.changed).localeCompare(String(b.changed)))).toEqual([
      { changed: "a-1", read: ["a-1"] },
      { changed: "b-1", read: ["b-1"] },
    ]);
  }, 20_000);
});
