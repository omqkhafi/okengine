/**
 * The Console data browser and SQL box on an OKModel `store.sql`: browse, edit, delete
 * and view-as through the OKModel client, on PGlite and, when `OKE_TEST_POSTGRES_URL`
 * is set, on PostgreSQL with the logins `okm roles apply` makes: reads as the viewer,
 * edits as `oke_console` setting the app role.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { index, schema, table, t } from "okmodel/pg";
import { columnTenancy, global, rlsTenancy } from "okmodel/tenancy";

import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { access } from "../../elements/store/access.ts";
import { store } from "../../elements/store/declare.ts";
import { okeSession } from "../../elements/store/session.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store/runtime.ts";
import type { Manifest } from "../../manifest/types.ts";
import { identityOf } from "../../kernel/principal.ts";
import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { leaseSharedModelDb } from "../../test/shared-model-db.ts";
import {
  adviseStoreSqlIndex,
  queryStoreSqlLocks,
  queryStoreSqlStats,
  StoreSqlStatsError,
} from "./store-stats.ts";
import { deleteStore, editStore, projectStoresList, queryStore, runStoreSql } from "./store.ts";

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
const path = (file: string) =>
  JSON.stringify(new URL(`../../elements/store/${file}`, import.meta.url).pathname);
/** The same schema, for the `okm` child that applies it. */
const COLUMN_SOURCE = `import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
const userAccounts = table("userAccounts", {
  id: t.identity(),
  emailAddress: t.text(),
  age: t.integer().default(0),
  passwordHash: t.text().default("s3cret").hidden(),
});
const plans = table("plans", { id: t.text().primaryKey(), name: t.text() }, { tenancy: global("shared by every tenant") });
export const columnSchema = schema({
  tables: [userAccounts, plans],
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
`;

const CONTEXT_KEY = "console-data-context-key-0123456789abcdef";
const session = okeSession({ keys: [CONTEXT_KEY] });
const notes = table("notes", {
  id: t.identity(),
  title: t.text(),
  secret: t.text().hidden().nullable(),
});
const invoices = table(
  "invoices",
  { id: t.identity(), ownerId: t.text(), memo: t.text(), secret: t.text().hidden().nullable() },
  {
    policies: access(session, "invoices", {
      owner: "ownerId",
      read: "own",
      create: "own",
      update: "own",
      delete: "any",
    }),
    indexes: (c) => [index(c.ownerId)],
  },
);
/** A hand-written policy that checks the owner only, so it hides rows from the operator too. */
const diaries = table(
  "diaries",
  { id: t.identity(), ownerId: t.text(), body: t.text() },
  {
    policies: () => ({
      owner_only: {
        as: "restrictive" as const,
        for: "all" as const,
        using: { ownerId: session.handles.principal },
        check: { ownerId: session.handles.principal },
      },
    }),
    indexes: (c) => [index(c.ownerId)],
  },
);
const catalogs = table(
  "catalogs",
  { id: t.text().primaryKey(), name: t.text() },
  {
    tenancy: global("shared by every tenant"),
    policies: access(session, "catalogs", { shared: true, read: "any", create: "any" }),
  },
);
const rlsSchema = schema({
  tables: [notes, invoices, diaries, catalogs],
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session,
});
const RLS_SOURCE = `import { index, schema, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";
import { okeSession } from ${path("session.ts")};
import { access } from ${path("access.ts")};
const session = okeSession({ keys: [${JSON.stringify(CONTEXT_KEY)}] });
const notes = table("notes", { id: t.identity(), title: t.text(), secret: t.text().hidden().nullable() });
const invoices = table(
  "invoices",
  { id: t.identity(), ownerId: t.text(), memo: t.text(), secret: t.text().hidden().nullable() },
  {
    policies: access(session, "invoices", { owner: "ownerId", read: "own", create: "own", update: "own", delete: "any" }),
    indexes: (c) => [index(c.ownerId)],
  },
);
const diaries = table(
  "diaries",
  { id: t.identity(), ownerId: t.text(), body: t.text() },
  {
    policies: () => ({
      owner_only: { as: "restrictive", for: "all", using: { ownerId: session.handles.principal }, check: { ownerId: session.handles.principal } },
    }),
    indexes: (c) => [index(c.ownerId)],
  },
);
const catalogs = table(
  "catalogs",
  { id: t.text().primaryKey(), name: t.text() },
  { tenancy: global("shared by every tenant"), policies: access(session, "catalogs", { shared: true, read: "any", create: "any" }) },
);
export const rlsSchema = schema({
  tables: [notes, invoices, diaries, catalogs],
  casing: "snake",
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session,
});
`;

const manifest = {
  oke: "1.0",
  app: "console-test",
  tenancy: { enabled: true },
  stores: { db: { facet: "sql" } },
} as unknown as Manifest;

/** A browse or edit as a user of `tenant`. */
const as = (userId: string, tenantId: string, scopes: readonly string[] = []) => ({
  rls: { gate: "member", userId, scopes: [...scopes], tenantId },
});

/** What the Console's session holds. */
const OPERATOR = { operator: "operator:test", operatorScopes: ["console:*"] };

interface Case {
  runtime: StoreRuntime;
  database?: SignedPostgres;
  close(): Promise<void>;
}

async function pgliteCase(): Promise<Case> {
  const lease = await leaseSharedModelDb([columnSchema]);
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver, ...memoryDrivers },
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

/** The schema as `okm` applies it, with the five logins of a starter. */
async function postgresCase(
  source: string,
  declared: typeof columnSchema | typeof rlsSchema,
): Promise<Case> {
  const database = await signedPostgres(OKE_TEST_POSTGRES_URL!, source);
  const before = {
    console: process.env.CONSOLE_DATABASE_URL,
    viewer: process.env.VIEWER_DATABASE_URL,
  };
  process.env.CONSOLE_DATABASE_URL = database.urls.console;
  process.env.VIEWER_DATABASE_URL = database.urls.viewer;
  const runtime = createStoreRuntime({
    drivers: { sql: postgresDriver, ...memoryDrivers },
    sql: { db: { name: "db", primary: { url: database.urls.app } } },
    modelAdapter: "bun",
  });
  runtime.register(
    store.sql("db", { schema: declared, classify: { diaries: { body: { pii: true } } } }),
  );
  return {
    runtime,
    database,
    async close() {
      for (const [name, value] of [
        ["CONSOLE_DATABASE_URL", before.console],
        ["VIEWER_DATABASE_URL", before.viewer],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await runtime.close();
      await database.drop();
    },
  };
}

/** One statement as the database's owner. */
async function asAdmin(box: Case, statement: string): Promise<void> {
  const admin = new Bun.SQL(box.database!.adminUrl, { max: 1 });
  try {
    await admin.unsafe(statement);
  } finally {
    await admin.close();
  }
}

/** The catalog lists and statistics, which read the same way under both tenancy kinds. */
function catalogTests(open: () => Case, table: string): void {
  const list = async (child: string) =>
    (await queryStore(open().runtime, manifest, { ref: "sql:db", child, limit: 1000 })).rows!;

  test("every catalog list reads the database, with typed cells and an origin", async () => {
    await asAdmin(open(), `CREATE INDEX by_hand ON ${table} (tenant_id)`);
    const indexes = await list("indexes");
    expect(indexes.find((row) => row.name === "by_hand")).toMatchObject({ table, origin: "live" });
    expect(indexes.find((row) => row.name === `${table}_pkey`)?.origin).toBe("declared");

    const extensions = await list("extensions");
    expect(extensions.find((row) => row.name === "plpgsql")?.enabled).toBe(true);
    expect(extensions.find((row) => row.name === "plpgsql")?.origin).toBe("live");
    expect(extensions.find((row) => row.name === "pg_stat_statements")?.origin).toBe("available");
    for (const child of ["functions", "triggers", "policies"]) {
      for (const row of await list(child)) expect(typeof row.name).toBe("string");
    }
    for (const row of await list("triggers")) expect(typeof row.enabled).toBe("boolean");
    await asAdmin(open(), "DROP INDEX by_hand");
  });

  test("a policy made by hand is shown as live, with code to paste", async () => {
    await asAdmin(
      open(),
      `CREATE POLICY by_hand ON ${table} AS RESTRICTIVE FOR DELETE TO PUBLIC USING (tenant_id <> 'locked')`,
    );
    try {
      const row = (await list("policies")).find((policy) => policy.name === "by_hand");
      expect(row).toMatchObject({
        table,
        origin: "live",
        command: "DELETE",
        permissive: "RESTRICTIVE",
        roles: "public",
        no_code: null,
      });
      expect(row!.code).toContain('as: "restrictive"');
      expect(row!.code).toContain("using: sql`(tenant_id <> 'locked'::text)`");
    } finally {
      await asAdmin(open(), `DROP POLICY by_hand ON ${table}`);
    }
  });

  test("the list carries each table's row-level security", async () => {
    const { runtime } = open();
    const { stores } = await projectStoresList({
      manifest: { ...manifest, stores: { db: { facet: "sql", tables: { [table]: {} } } } },
      runtime,
      declaredFingerprint: "x",
      appliedFingerprint: "x",
    });
    expect(stores[0]!.catalogError).toBeUndefined();
    const child = stores[0]!.children.find((row) => row.name === table);
    const policies = (await list("policies")).filter((row) => row.table === table);
    expect(child?.rlsPolicyCount).toBe(policies.length);
    expect(typeof child?.rls).toBe("boolean");
  });

  test("a catalog that cannot be read is an error, not an empty list", async () => {
    const { app } = open().database!.names;
    await asAdmin(open(), "REVOKE SELECT ON pg_catalog.pg_policies FROM PUBLIC");
    try {
      await expect(list("policies")).rejects.toThrow("permission denied");
    } finally {
      await asAdmin(open(), "GRANT SELECT ON pg_catalog.pg_policies TO PUBLIC");
    }
    expect(app).toBeDefined();
  });

  test("statistics never create the extension, and then show the app's own queries", async () => {
    const { runtime } = open();
    const missing = await queryStoreSqlStats(runtime, "sql:db").catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(StoreSqlStatsError);
    expect((missing as StoreSqlStatsError).code).toBe("PgStatStatementsNotCreated");
    expect((missing as StoreSqlStatsError).message).toContain(
      "CREATE EXTENSION IF NOT EXISTS pg_stat_statements;",
    );
    const enabled = async () =>
      (await list("extensions")).find((row) => row.name === "pg_stat_statements")?.enabled;
    expect(await enabled()).toBe(false);

    await asAdmin(open(), "CREATE EXTENSION pg_stat_statements");
    expect(await enabled()).toBe(true);
    const app = new Bun.SQL(open().database!.urls.app, { max: 1 });
    await app.unsafe(`SELECT count(*) AS app_query_marker, pg_sleep(0.2) FROM ${table}`);
    await app.close();
    const stats = await queryStoreSqlStats(runtime, "sql:db").catch((error: unknown) => error);
    if (stats instanceof StoreSqlStatsError) {
      // A server started without the library cannot collect statements.
      expect(stats.code).toBe("PgStatStatementsNotPreloaded");
      return;
    }
    const texts = (stats as Awaited<ReturnType<typeof queryStoreSqlStats>>).statements.map(
      (row) => row.query,
    );
    expect(texts.some((text) => text?.includes("app_query_marker"))).toBe(true);
  });

  test("locks read, and the advisor's statement is a bound parameter", async () => {
    const { runtime } = open();
    expect((await queryStoreSqlLocks(runtime, "sql:db")).rows).toEqual([]);
    const statement = `SELECT '$1; it''s' AS a FROM ${table}`.replace(";", "");
    await asAdmin(
      open(),
      `CREATE FUNCTION public.index_advisor(query text) RETURNS TABLE (
         startup_cost_before jsonb, startup_cost_after jsonb, total_cost_before jsonb,
         total_cost_after jsonb, index_statements text[], errors text[])
       LANGUAGE sql AS $$ SELECT '1'::jsonb, '1'::jsonb, '2'::jsonb, '1'::jsonb, ARRAY[query], ARRAY[]::text[] $$;
       GRANT EXECUTE ON FUNCTION public.index_advisor(text) TO PUBLIC`,
    );
    const advice = await adviseStoreSqlIndex(runtime, "sql:db", statement);
    expect(advice.indexStatements).toEqual([statement]);
    await asAdmin(open(), "DROP FUNCTION public.index_advisor(text)");
  });
}

/**
 * Column tenancy takes no typed write: `writeSql()` would change every tenant. PGlite takes
 * none either, and DDL and `EXPLAIN ANALYZE` never run.
 */
async function expectWritesRefused(box: Case, table: string, pglite: boolean): Promise<void> {
  const run = (text: string, scopes: readonly string[] = OPERATOR.operatorScopes) =>
    runStoreSql(box.runtime, "sql:db", text, {
      operator: "operator:test",
      operatorScopes: scopes,
      tenant: "acme",
    });
  const update = `UPDATE ${table} SET tenant_id = 'x'`;
  await expect(run(update, ["console:store.sql:read"])).rejects.toThrow("console:store.sql:write");
  await expect(run(update)).rejects.toThrow(
    pglite ? "needs PostgreSQL" : "column or composite tenancy",
  );
  for (const text of [`EXPLAIN ANALYZE DELETE FROM ${table}`, `DROP TABLE ${table}`]) {
    await expect(run(text)).rejects.toThrow("schema and a migration");
  }
}

const variants: { name: string; open: () => Promise<Case> }[] = [
  { name: "pglite", open: pgliteCase },
  ...(OKE_TEST_POSTGRES_URL
    ? [{ name: "postgres", open: () => postgresCase(COLUMN_SOURCE, columnSchema) }]
    : []),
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
        { ref: "sql:db", child: "user_accounts", ...OPERATOR, ...input },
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
      await expect(
        edit({ id, patch: { email_address: "taken@acme.test" }, ...as("u1", "acme") }),
      ).rejects.toThrow("no row was changed");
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
        ...OPERATOR,
      });
      expect(await emails({ tenant: "acme" })).toEqual(["a@acme.test"]);
      await expect(edit({ id: "999999", patch: { age: "1" } })).rejects.toThrow(
        "no row was changed",
      );
    });

    test("a global table browses without a tenant filter", async () => {
      await editStore(
        box.runtime,
        manifest,
        {
          ref: "sql:db",
          child: "plans",
          tenant: "acme",
          patch: { id: "free", name: "Free" },
          ...OPERATOR,
        },
        { production: false },
      );
      const result = await queryStore(box.runtime, manifest, {
        ref: "sql:db",
        child: "plans",
        tenant: "globex",
      });
      expect(result.rows).toEqual([{ id: "free", name: "Free" }]);
    });

    test("a write from the SQL box is refused and changes nothing", async () => {
      const before = (await browse()).rows;
      await expectWritesRefused(box, "user_accounts", variant.name === "pglite");
      expect((await browse()).rows).toEqual(before!);
    });

    if (variant.name === "postgres") catalogTests(() => box, "user_accounts");

    test("the SQL console refuses view as", async () => {
      await expect(
        runStoreSql(box.runtime, "sql:db", "SELECT 1", { ...as("u1", "acme") }),
      ).rejects.toThrow(
        variant.name === "pglite" ? "needs PostgreSQL" : "row-level security tenancy",
      );
    });
  });
}

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "Console data browser and SQL box, rls tenancy, postgres",
  () => {
    let box: Case;
    const browse = (child: string, extra: Partial<Parameters<typeof queryStore>[2]> = {}) =>
      queryStore(box.runtime, manifest, { ref: "sql:db", child, ...OPERATOR, ...extra });
    const edit = (
      child: string,
      input: Omit<Parameters<typeof editStore>[2], "ref" | "child">,
      dryRun = false,
    ) =>
      editStore(
        box.runtime,
        manifest,
        { ref: "sql:db", child, ...OPERATOR, ...input },
        { production: false, dryRun },
      );
    const sqlBox = (text: string, extra: Partial<Parameters<typeof runStoreSql>[3]> = {}) =>
      runStoreSql(box.runtime, "sql:db", text, {
        manifest,
        operator: "operator:test",
        ...extra,
      });
    const column = async (child: string, name: string, extra = {}) =>
      (await browse(child, extra)).rows!.map((row) => String(row[name])).sort();
    const idOf = async (child: string, name: string, value: string) =>
      String((await browse(child)).rows!.find((row) => row[name] === value)!.id);

    beforeAll(async () => {
      box = await postgresCase(RLS_SOURCE, rlsSchema);
      for (const [tenant, title] of [
        ["acme", "a"],
        ["globex", "g"],
      ] as const) {
        await edit("notes", { patch: { title, secret: "hush", tenant_id: tenant } });
      }
      for (const [tenant, owner, memo] of [
        ["acme", "u1", "u1-acme"],
        ["acme", "u2", "u2-acme"],
        ["globex", "u1", "u1-globex"],
      ] as const) {
        await edit("invoices", { patch: { owner_id: owner, memo, tenant_id: tenant } });
      }
      await edit("catalogs", { patch: { id: "c1", name: "Shared" } });
      // The hand-written policy refuses the operator, so the owner's rows come from SQL.
      const admin = new Bun.SQL(box.database!.adminUrl, { max: 1 });
      await admin.unsafe(
        `INSERT INTO diaries (tenant_id, owner_id, body) VALUES ('acme', 'u1', 'mine'), ('acme', 'u2', 'theirs')`,
      );
      await admin.close();
    }, 90_000);

    afterAll(async () => {
      await box.close();
    });

    test("the operator browses every tenant or one, without hidden columns", async () => {
      expect(await column("notes", "title")).toEqual(["a", "g"]);
      expect((await browse("notes", { tenant: "globex" })).rows).toEqual([
        { id: expect.anything(), title: "g", tenant_id: "globex" },
      ]);
      expect(await column("invoices", "memo")).toEqual(["u1-acme", "u1-globex", "u2-acme"]);
      expect((await browse("notes")).appPolicies).toBeUndefined();
    });

    test("a hand-written owner policy hides rows from the operator, and the result says so", async () => {
      const result = await browse("diaries");
      expect(result.rows).toEqual([]);
      expect(result.appPolicies).toBe(true);
    });

    test("view as matches the app login for every rule", async () => {
      await box.runtime.startModels();
      const decl = box.runtime.declarations.get("sql:db") as Parameters<
        StoreRuntime["modelClient"]
      >[0];
      const cases = [
        ["invoices", "u1", "acme", ["invoices:read"]],
        ["invoices", "u1", "acme", ["invoices:read:own"]],
        ["invoices", "u1", "acme", []],
        ["invoices", "u1", "globex", ["invoices:read:own"]],
        ["catalogs", "u1", "acme", ["catalogs:read"]],
        ["catalogs", "u1", "acme", []],
        ["diaries", "u1", "acme", []],
      ] as const;
      for (const [child, user, tenant, scopes] of cases) {
        const facts = { userId: user, operatorId: null, scopes };
        const app = box.runtime.modelClient(
          decl,
          identityOf("http", "r1", tenant, facts),
          () => {},
        ) as unknown as Record<string, { find(o: object): Promise<{ id: unknown }[]> }>;
        const expected = (await app[child]!.find({ limit: 50 })).map((r) => String(r.id)).sort();
        const seen = await column(child, "id", as(user, tenant, scopes));
        expect([child, tenant, scopes, seen]).toEqual([child, tenant, scopes, expected]);
      }
      expect(await column("invoices", "memo", as("u1", "acme", ["invoices:read:own"]))).toEqual([
        "u1-acme",
      ]);
    });

    test("an edit, an insert and a delete run as the app role inside the row's tenant", async () => {
      const id = await idOf("invoices", "memo", "u2-acme");
      await edit("invoices", { id, patch: { memo: "edited" } });
      expect(await column("invoices", "memo")).toContain("edited");
      await edit("invoices", { id, patch: { memo: "u2-acme" } });

      await edit("invoices", { tenant: "acme", patch: { owner_id: "u9", memo: "extra" } });
      const added = await idOf("invoices", "memo", "extra");
      expect(
        await deleteStore(box.runtime, {
          ref: "sql:db",
          child: "invoices",
          ids: [added],
          ...OPERATOR,
        }),
      ).toEqual({ deleted: 1 });
      // Another tenant's row is not there for a write scoped to this one.
      await expect(
        edit("invoices", { id, tenant: "globex", patch: { memo: "x" } }),
      ).rejects.toThrow("no row was changed");
    });

    test("a preview leaves nothing", async () => {
      const id = await idOf("invoices", "memo", "u2-acme");
      await edit("invoices", { id, patch: { memo: "never" } }, true);
      await edit("invoices", { tenant: "acme", patch: { owner_id: "u9", memo: "never" } }, true);
      expect(await column("invoices", "memo")).toEqual(["u1-acme", "u1-globex", "u2-acme"]);
    });

    test("an operator with the read scope alone is refused, with access() and without", async () => {
      const reader = { operatorScopes: ["console:store.sql:read"] };
      const refused = "A write needs console:store.sql:write.";
      const invoice = await idOf("invoices", "memo", "u2-acme");
      // `notes` has no access() policy: only this check stands.
      const note = await idOf("notes", "title", "a");
      for (const [child, id, patch] of [
        ["invoices", invoice, { memo: "x" }],
        ["notes", note, { title: "x" }],
      ] as const) {
        for (const dryRun of [false, true]) {
          await expect(edit(child, { id, patch, ...reader }, dryRun)).rejects.toThrow(refused);
        }
        await expect(
          deleteStore(box.runtime, { ref: "sql:db", child, ids: [id], ...reader }),
        ).rejects.toThrow(refused);
      }
      for (const preview of [true, false]) {
        await expect(
          sqlBox("DELETE FROM notes", { ...reader, tenant: "acme", preview }),
        ).rejects.toThrow(refused);
      }
      expect(await column("notes", "title")).toEqual(["a", "g"]);
      expect(await column("invoices", "memo")).toEqual(["u1-acme", "u1-globex", "u2-acme"]);
    });

    /** A write of the SQL box by an operator with the write scope, in `acme`. */
    const write = (text: string, extra: Partial<Parameters<typeof runStoreSql>[3]> = {}) =>
      sqlBox(text, { ...OPERATOR, tenant: "acme", ...extra });

    test("a typed write is previewed, then changes the selected tenant only", async () => {
      const text = "UPDATE notes SET title = 'z'";
      expect(await write(text, { preview: true })).toMatchObject({
        affected: 1,
        preview: true,
        rows: [],
      });
      expect(await column("notes", "title")).toEqual(["a", "g"]);
      expect(await write(`-- why\n${text};`)).toMatchObject({ affected: 1, preview: false });
      expect(await column("notes", "title")).toEqual(["g", "z"]);
      const back = "WITH old AS (SELECT 'a'::text AS t) UPDATE notes SET title = old.t FROM old";
      expect((await write(back)).affected).toBe(1);
      expect(await column("notes", "title")).toEqual(["a", "g"]);
    });

    test("a typed insert for another tenant is refused", async () => {
      await expect(
        write("INSERT INTO notes (title, tenant_id) VALUES ('x', 'globex')"),
      ).rejects.toThrow("row-level security");
      expect(await column("notes", "title")).toEqual(["a", "g"]);
    });

    test("RETURNING is refused beside a table with hidden columns, and works without one", async () => {
      for (const text of [
        "UPDATE notes SET title = title RETURNING *",
        "UPDATE notes AS n SET title = title RETURNING n.secret AS shown",
        'DELETE FROM "notes" RETURNING id',
        "UPDATE catalogs SET name = name RETURNING (SELECT secret FROM invoices LIMIT 1)",
      ]) {
        await expect(write(text, { preview: true })).rejects.toThrow(/Hidden: \w+ \(secret\)/);
      }
      const returned = await write(
        "UPDATE catalogs SET name = name RETURNING id, name, 'a@acme.test' AS body",
      );
      expect(returned).toMatchObject({ affected: 1, masked: true });
      // `diaries.body` is classified, so a returned `body` is masked, as in a read.
      expect(returned.rows).toEqual([{ id: "c1", name: "Shared", body: "[redacted]" }]);
      expect(await column("notes", "title")).toEqual(["a", "g"]);
    });

    test("a write no row takes changes 0 rows", async () => {
      expect((await write("UPDATE diaries SET body = 'x'")).affected).toBe(0);
    });

    test("what the box does not write is refused, with the reason", async () => {
      const update = "UPDATE notes SET title = 'x'";
      await expect(write(update, { tenant: undefined })).rejects.toThrow("Select a tenant");
      await expect(write(update, as("u1", "acme"))).rejects.toThrow("Turn view as off");
      await expect(write(`${update}; SELECT 1`)).rejects.toThrow("one statement");
      for (const text of [
        "CREATE TABLE t (id text)",
        "GRANT SELECT ON notes TO PUBLIC",
        "EXPLAIN ANALYZE DELETE FROM notes",
      ]) {
        await expect(write(text)).rejects.toThrow("schema and a migration");
      }
      for (const table of [
        "oke.anything",
        '"oke_console".anything',
        "oke_crons",
        "public.oke_audit",
      ]) {
        await expect(write(`DELETE FROM ${table}`)).rejects.toThrow("engine table");
      }
      // OKModel's own refusal comes through.
      await expect(
        write("WITH d AS (DELETE FROM notes RETURNING 1) DELETE FROM notes"),
      ).rejects.toThrow();
      expect(await column("notes", "title")).toEqual(["a", "g"]);
    });

    test("the SQL box reads every tenant, read-only, and says why a statement failed", async () => {
      const read = await sqlBox("SELECT memo FROM invoices ORDER BY memo");
      expect(read.rows).toEqual([{ memo: "u1-acme" }, { memo: "u1-globex" }, { memo: "u2-acme" }]);
      expect(read.truncatedAt).toBeUndefined();
      expect((await sqlBox("SELECT 1 AS n, 2 AS n")).rows).toEqual([{ n: "1", n_2: "2" }]);
      expect((await sqlBox("SELECT generate_series(1, 600)")).truncatedAt).toBe(500);
      await expect(sqlBox("SELECT 1/0")).rejects.toThrow("division by zero");
      await expect(sqlBox("SELECT * FROM invoices")).rejects.toThrow(
        "invoices has hidden columns (secret): name the columns you select",
      );
      await expect(sqlBox("SELECT secret FROM invoices")).rejects.toThrow("permission denied");
      await expect(sqlBox("SELECT set_config('role', 'x', true); SELECT 1")).rejects.toThrow();
      await expect(
        sqlBox("WITH d AS (DELETE FROM notes RETURNING 1) SELECT * FROM d"),
      ).rejects.toThrow();
      expect(await column("notes", "title")).toEqual(["a", "g"]);
    });

    test("the SQL box cannot switch to the app role and read a hidden column", async () => {
      const { app } = box.database!.names;
      await expect(
        sqlBox(
          `SELECT set_config('role', '${app}', true), query_to_xml('select secret from invoices', true, true, '')`,
        ),
      ).rejects.toThrow(/permission denied to set role/);
    });

    test("EXPLAIN plans on the viewer login, one statement only", async () => {
      const plan = await sqlBox("EXPLAIN SELECT memo FROM invoices");
      expect(JSON.stringify(plan.rows)).toContain("invoices");
      await expect(sqlBox("EXPLAIN SELECT 1; COMMIT; DELETE FROM notes")).rejects.toThrow(
        "one statement",
      );
      await expect(sqlBox("EXPLAIN DELETE FROM notes")).rejects.toThrow("permission denied");
    });

    test("the SQL box masks a classified column until the read reveals it", async () => {
      const text = "SELECT 'a@acme.test' AS body";
      const masked = await sqlBox(text);
      expect(masked.masked).toBe(true);
      expect(masked.rows).toEqual([{ body: "[redacted]" }]);
      expect((await sqlBox(text, { revealPii: true })).rows).toEqual([{ body: "a@acme.test" }]);
    });

    catalogTests(() => box, "notes");

    test("a policy OKModel writes itself offers a reason and no code", async () => {
      const reasons = new Map(
        (await browse("policies", { limit: 1000 })).rows!.map((row) => [
          `${String(row.table)}.${String(row.name)}`,
          [row.origin, row.no_code, row.code === ""],
        ]),
      );
      expect(reasons.get("notes.notes_tenant")).toEqual(["declared", "tenancy", true]);
      expect(reasons.get("invoices.access_read")).toEqual(["declared", "access", true]);
      expect(reasons.get("diaries.owner_only")).toEqual(["declared", null, false]);
    });

    test("view as works in the SQL box on rls tenancy", async () => {
      const read = await sqlBox(
        "SELECT memo FROM invoices",
        as("u1", "acme", ["invoices:read:own"]),
      );
      expect(read.rows).toEqual([{ memo: "u1-acme" }]);
      expect(read.gateApplied).toBe(true);
    });
  },
);

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "upgrade from the four roles, postgres",
  () => {
    test("the bypass goes, the viewer reads, and the console login reads nothing by itself", async () => {
      const database = await signedPostgres(OKE_TEST_POSTGRES_URL!, RLS_SOURCE, {}, [], {
        previousRoles: true,
      });
      const run = async (url: string, statement: string) => {
        const sql = new Bun.SQL(url, { max: 1 });
        try {
          return (await sql.unsafe(statement)) as Record<string, unknown>[];
        } finally {
          await sql.close();
        }
      };
      const bypass = async () =>
        (
          await run(
            database.adminUrl,
            `SELECT rolbypassrls AS "on" FROM pg_roles WHERE rolname = '${database.names.console}'`,
          )
        )[0]!.on;
      try {
        await run(database.adminUrl, "INSERT INTO notes (tenant_id, title) VALUES ('acme', 'a')");
        expect(await bypass()).toBe(true);
        await database.upgrade();
        expect(await bypass()).toBe(false);
        // Granted to the viewer, and closed without signed scopes.
        expect(await run(database.urls.viewer, "SELECT count(*)::int AS n FROM notes")).toEqual([
          { n: 0 },
        ]);
        await expect(run(database.urls.console, "SELECT count(*) FROM notes")).rejects.toThrow(
          "permission denied",
        );
      } finally {
        await database.drop();
      }
    }, 120_000);
  },
);

const PLAIN_SOURCE = `import { schema, table, t } from "okmodel/pg";
export const plain = schema({
  casing: "snake",
  tables: [table("todos", { id: t.identity(), title: t.text() })],
});
`;

test.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "with no tenancy and no session, the SQL box writes on the editor login",
  async () => {
    const todos = table("todos", { id: t.identity(), title: t.text() });
    const plain = schema({ casing: "snake", tables: [todos] });
    const box = await postgresCase(PLAIN_SOURCE, plain as unknown as typeof columnSchema);
    try {
      const run = (text: string, preview = false) =>
        runStoreSql(box.runtime, "sql:db", text, { ...OPERATOR, preview });
      const insert = "INSERT INTO todos (title) VALUES ('one') RETURNING title";
      const titles = async () => (await run("SELECT title FROM todos")).rows;
      expect(await run(insert, true)).toMatchObject({ affected: 1, rows: [{ title: "one" }] });
      expect(await titles()).toEqual([]);
      expect((await run(insert)).affected).toBe(1);
      expect(await titles()).toEqual([{ title: "one" }]);
    } finally {
      await box.close();
    }
  },
  90_000,
);

describe("Console data browser, column types", () => {
  test("a bigint, a numeric and a date are written from form text as the client takes them", async () => {
    const items = table("items", {
      id: t.bigint({ as: "bigint" }).primaryKey(),
      count: t.bigint({ as: "number" }),
      code: t.bigint(),
      price: t.numeric(10, 2, { as: "number" }).nullable(),
      due: t.timestamptz({ mode: "date" }).nullable(),
    });
    const itemsSchema = schema({ tables: [items] });
    const lease = await leaseSharedModelDb([itemsSchema]);
    const runtime = createStoreRuntime({
      drivers: { sql: pgliteDriver, ...memoryDrivers },
      sqlUrl: "memory://items",
      modelConnect: async () => lease.connect,
    });
    runtime.register(store.sql("db", { schema: itemsSchema }));
    const at = { ref: "sql:db", child: "items", ...OPERATOR } as const;
    const apply = { production: false, dryRun: false };
    try {
      await editStore(runtime, null, { ...at, patch: { id: "5", count: "6", code: "7" } }, apply);
      await editStore(
        runtime,
        null,
        { ...at, id: "5", patch: { count: "8", price: "9.5", due: "2026-01-02T00:00:00.000Z" } },
        apply,
      );
      const { rows } = await queryStore(runtime, null, at);
      expect(JSON.parse(JSON.stringify(rows))).toEqual([
        { id: "5", count: 8, code: "7", price: 9.5, due: "2026-01-02T00:00:00.000Z" },
      ]);
      expect(await deleteStore(runtime, { ...at, ids: ["5"] })).toEqual({ deleted: 1 });
    } finally {
      await runtime.close();
      lease.release();
    }
  }, 30_000);
});
