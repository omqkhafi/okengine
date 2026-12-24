/**
 * The Console data browser on an OKModel `store.sql`: browse, edit, delete and
 * view-as through the OKModel client, on PGlite and, when
 * `OKE_TEST_POSTGRES_URL` is set, on PostgreSQL with the `oke_console` login.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { open as openBun } from "okmodel/pg/bun";
import { columnTenancy, global, rlsTenancy } from "okmodel/tenancy";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { store } from "../../elements/store/declare.ts";
import { okeSession } from "../../elements/store/session.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store/runtime.ts";
import type { Manifest } from "../../manifest/types.ts";
import { signedPostgres } from "../../kernel/signed-db.fixture.ts";
import { appLoginFor, isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { leaseSharedModelDb } from "../../test/shared-model-db.ts";
import { deleteStore, editStore, queryStore, runStoreSql } from "./store.ts";

/** Declared in camel case so `casing: "snake"` renames the table and its columns. */
const userAccounts = table("userAccounts", {
  id: t.identity(),
  emailAddress: t.text(),
  age: t.integer().default(0),
  passwordHash: t.text().default("s3cret").hidden(),
});
const plans = table(
  "plans",
  { id: t.text().primaryKey(), name: t.text() },
  { tenancy: global("shared by every tenant") },
);
const columnSchema = schema({
  tables: [userAccounts, plans],
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
const CONTEXT_KEY = "console-data-context-key-0123456789abcdef";
const notes = table("notes", {
  id: t.identity(),
  title: t.text(),
  secret: t.text().hidden().nullable(),
});
const rlsSchema = schema({
  tables: [notes],
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session: okeSession({ keys: [CONTEXT_KEY] }),
});
/** The same schema, for the `okm` child that applies it. */
const RLS_SOURCE = `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { okeSession } from ${JSON.stringify(new URL("../../elements/store/session.ts", import.meta.url).pathname)};
const notes = table("notes", { id: t.identity(), title: t.text(), secret: t.text().hidden().nullable() });
export const rlsSchema = schema({
  tables: [notes],
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session: okeSession({ keys: [${JSON.stringify(CONTEXT_KEY)}] }),
});
`;

const manifest = {
  oke: "1.0",
  app: "console-test",
  tenancy: { enabled: true },
  stores: { db: { facet: "sql" } },
} as unknown as Manifest;

const { sql: _sql, ...memoryOthers } = memoryDrivers;
const PG = (await isolatedPostgres())?.url;

/** A browse or edit as a user of `tenant`. */
const as = (userId: string, tenantId: string) => ({
  rls: { gate: "member", userId, scopes: [], tenantId },
});

interface Case {
  runtime: StoreRuntime;
  close(): Promise<void>;
}

async function pgliteCase(): Promise<Case> {
  const lease = await leaseSharedModelDb([columnSchema]);
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver, ...memoryOthers },
    sqlUrl: "memory://",
    // The Console's store handle opens PGlite beside the model client; keep it in memory.
    sql: { db: { name: "db", primary: { url: "memory://console-model-data" } } },
    modelConnect: async () => lease.connect,
  });
  runtime.register(store.sql("db", { schema: columnSchema }));
  return {
    runtime,
    async close() {
      await runtime.close();
      lease.release();
    },
  };
}

/** The app login for the runtime and a `BYPASSRLS` login as `CONSOLE_DATABASE_URL`. */
async function postgresCase(url: string) {
  const harness = await testing(openBun({ url }), { schema: columnSchema });
  const app = await appLoginFor(url);
  const name = `oke_test_console_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const admin = new Bun.SQL(url, { max: 1 });
  for (const statement of [
    `CREATE ROLE "${name}" LOGIN NOSUPERUSER BYPASSRLS PASSWORD 'pw${name}'`,
    `GRANT USAGE ON SCHEMA public TO "${name}"`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${name}"`,
  ]) {
    await admin.unsafe(statement);
  }
  const consoleUrl = new URL(url);
  consoleUrl.username = name;
  consoleUrl.password = `pw${name}`;
  const before = process.env.CONSOLE_DATABASE_URL;
  process.env.CONSOLE_DATABASE_URL = consoleUrl.toString();
  const runtime = createStoreRuntime({
    drivers: { sql: postgresDriver, ...memoryOthers },
    sql: { db: { name: "db", primary: { url: app.url } } },
    modelAdapter: "bun",
  });
  runtime.register(store.sql("db", { schema: columnSchema }));
  return {
    runtime,
    async close() {
      if (before === undefined) delete process.env.CONSOLE_DATABASE_URL;
      else process.env.CONSOLE_DATABASE_URL = before;
      await runtime.close();
      await harness.close();
      await admin.unsafe(`DROP OWNED BY "${name}"`);
      await admin.unsafe(`DROP ROLE "${name}"`);
      await admin.close();
      await app.drop();
    },
  };
}

/** The signed schema as `okm` applies it: the app login, and `oke_console` for the operator. */
async function signedCase(server: string): Promise<Case> {
  const database = await signedPostgres(server, RLS_SOURCE);
  const before = process.env.CONSOLE_DATABASE_URL;
  process.env.CONSOLE_DATABASE_URL = database.urls.console;
  const runtime = createStoreRuntime({
    drivers: { sql: postgresDriver, ...memoryOthers },
    sql: { db: { name: "db", primary: { url: database.urls.app } } },
    modelAdapter: "bun",
  });
  runtime.register(store.sql("db", { schema: rlsSchema }));
  return {
    runtime,
    async close() {
      if (before === undefined) delete process.env.CONSOLE_DATABASE_URL;
      else process.env.CONSOLE_DATABASE_URL = before;
      await runtime.close();
      await database.drop();
    },
  };
}

const variants: { name: string; open: () => Promise<Case> }[] = [
  { name: "pglite", open: pgliteCase },
  ...(PG ? [{ name: "postgres", open: () => postgresCase(PG) }] : []),
];

for (const variant of variants) {
  describe(`Console data browser, column tenancy, ${variant.name}`, () => {
    let box: Case;
    const browse = (extra: Partial<Parameters<typeof queryStore>[2]> = {}) =>
      queryStore(box.runtime, manifest, {
        ref: "sql:db",
        child: "user_accounts",
        ...extra,
      });
    const edit = (input: Omit<Parameters<typeof editStore>[2], "ref" | "child">, dryRun = false) =>
      editStore(
        box.runtime,
        manifest,
        { ref: "sql:db", child: "user_accounts", ...input },
        { production: false, dryRun },
      );
    const emails = async (extra: Partial<Parameters<typeof queryStore>[2]> = {}) =>
      (await browse(extra)).rows!.map((row) => String(row.email_address)).sort();

    beforeAll(async () => {
      box = await variant.open();
      await edit({ tenant: "acme", patch: { email_address: "a@acme.test", age: "41" } });
      await edit({ tenant: "globex", patch: { email_address: "g@globex.test" } });
    }, 60_000);

    afterAll(async () => {
      await box.close();
    });

    test("rows are keyed by SQL names, without hidden columns, under casing", async () => {
      const result = await browse({ tenant: "acme" });
      expect(result.rows).toEqual([
        { id: expect.anything(), email_address: "a@acme.test", age: 41, tenant_id: "acme" },
      ]);
    });

    test("the operator sees one tenant or all of them", async () => {
      expect(await emails({ tenant: "globex" })).toEqual(["g@globex.test"]);
      expect(await emails()).toEqual(["a@acme.test", "g@globex.test"]);
    });

    test("view as shows the principal's tenant only", async () => {
      const result = await browse(as("u1", "acme"));
      expect(result.rows!.map((row) => row.email_address)).toEqual(["a@acme.test"]);
      expect(result.rls).toEqual({ gate: "member", userId: "u1", applied: true });
      expect(await emails({ tenant: "globex", ...as("u1", "acme") })).toEqual([]);
    });

    test("view as cannot change another tenant's row", async () => {
      const id = String((await browse({ tenant: "globex" })).rows![0]!.id);
      await edit({ id, patch: { email_address: "taken@acme.test" }, ...as("u1", "acme") });
      expect(await emails({ tenant: "globex" })).toEqual(["g@globex.test"]);
    });

    test("a preview changes nothing", async () => {
      const id = String((await browse({ tenant: "acme" })).rows![0]!.id);
      const result = await edit({ id, tenant: "acme", patch: { age: "99" } }, true);
      expect(result.applied).toBe(false);
      expect((await browse({ tenant: "acme" })).rows![0]!.age).toBe(41);
    });

    test("insert takes the tenant from the patch; update and delete by id", async () => {
      await edit({ patch: { email_address: "n@acme.test", tenant_id: "acme" } });
      const added = (await browse({ tenant: "acme" })).rows!.find(
        (row) => row.email_address === "n@acme.test",
      )!;
      await edit({ id: String(added.id), tenant: "acme", patch: { age: "7" } });
      expect((await browse({ tenant: "acme" })).rows!.map((row) => row.age).sort()).toEqual([
        41, 7,
      ]);
      await deleteStore(box.runtime, {
        ref: "sql:db",
        child: "user_accounts",
        tenant: "acme",
        ids: [String(added.id)],
      });
      expect(await emails({ tenant: "acme" })).toEqual(["a@acme.test"]);
    });

    test("a global table browses without a tenant filter", async () => {
      await editStore(
        box.runtime,
        manifest,
        { ref: "sql:db", child: "plans", tenant: "acme", patch: { id: "free", name: "Free" } },
        { production: false },
      );
      const result = await queryStore(box.runtime, manifest, {
        ref: "sql:db",
        child: "plans",
        tenant: "globex",
      });
      expect(result.rows).toEqual([{ id: "free", name: "Free" }]);
    });

    test("the SQL console refuses view as", async () => {
      await expect(
        runStoreSql(box.runtime, "sql:db", "SELECT 1", { allowWrite: false, ...as("u1", "acme") }),
      ).rejects.toThrow("view as is not available in the SQL console");
    });
  });
}

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "Console data browser, RLS tenancy behind BYPASSRLS, postgres",
  () => {
    let box: Case;
    const browse = (extra: Partial<Parameters<typeof queryStore>[2]> = {}) =>
      queryStore(box.runtime, manifest, { ref: "sql:db", child: "notes", ...extra });

    beforeAll(async () => {
      box = await signedCase(OKE_TEST_POSTGRES_URL!);
      for (const [tenant, title] of [
        ["acme", "a"],
        ["globex", "g"],
      ]) {
        await editStore(
          box.runtime,
          manifest,
          { ref: "sql:db", child: "notes", patch: { title, tenant_id: tenant } },
          { production: false },
        );
      }
    }, 60_000);

    afterAll(async () => {
      await box.close();
    });

    test("the operator reads through the console login, hidden columns dropped", async () => {
      expect((await browse()).rows!.map((row) => row.title).sort()).toEqual(["a", "g"]);
      const one = (await browse({ tenant: "globex" })).rows!;
      expect(one).toEqual([{ id: expect.anything(), title: "g", tenant_id: "globex" }]);
    });

    test("view as runs on the app login, under the tenant policy", async () => {
      const rows = (await browse(as("u1", "acme"))).rows!;
      expect(rows.map((row) => row.title)).toEqual(["a"]);
    });
  },
);
