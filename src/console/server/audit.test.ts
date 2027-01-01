/**
 * The Console's Audit page and row History: filters, keyset pages and masking, on
 * PGlite and, when `OKE_TEST_POSTGRES_URL` is set, through the viewer login.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { auditSchema } from "../../elements/store/audit.fixture.ts";
import { store } from "../../elements/store/declare.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store/runtime.ts";
import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { leaseSharedModelDb } from "../../test/shared-model-db.ts";
import { deleteStore, editStore, queryStore, runStoreSql } from "./store.ts";
import { readAuditLog, readRowHistory } from "./audit.ts";

const KEY = "console-audit-context-key-0123456789abcdef";
const { schema } = auditSchema([KEY]);
const FIXTURE = new URL("../../elements/store/audit.fixture.ts", import.meta.url).pathname;
const source = (
  tenancy: "rls" | "column",
) => `import { auditSchema } from ${JSON.stringify(FIXTURE)};
export const appSchema = auditSchema([process.env.OKE_CONTEXT_KEY], { tenancy: "${tenancy}" }).schema;
`;
/** `sensitive` in `classify` tags a column as personal, as `pii` does. */
const CLASSIFY = { plans: { name: { sensitive: true } } };
const OPERATOR = { operator: "operator:test", operatorScopes: ["console:*"] };

interface Case {
  runtime: StoreRuntime;
  close(): Promise<void>;
}

async function pgliteCase(): Promise<Case> {
  const lease = await leaseSharedModelDb([schema]);
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver, ...memoryDrivers },
    sqlUrl: "memory://",
    sql: { db: { name: "db", primary: { url: "memory://console-audit" } } },
    modelConnect: async () => lease.connect,
  });
  runtime.register(store.sql("db", { schema, classify: CLASSIFY }));
  return {
    runtime,
    async close() {
      await runtime.close();
      lease.release();
    },
  };
}

async function postgresCase(tenancy: "rls" | "column"): Promise<Case> {
  const database: SignedPostgres = await signedPostgres(OKE_TEST_POSTGRES_URL!, source(tenancy), {
    OKE_CONTEXT_KEY: KEY,
  });
  const before = {
    CONSOLE_DATABASE_URL: process.env.CONSOLE_DATABASE_URL,
    VIEWER_DATABASE_URL: process.env.VIEWER_DATABASE_URL,
  };
  process.env.CONSOLE_DATABASE_URL = database.urls.console;
  process.env.VIEWER_DATABASE_URL = database.urls.viewer;
  const runtime = createStoreRuntime({
    drivers: { sql: postgresDriver, ...memoryDrivers },
    sql: { db: { name: "db", primary: { url: database.urls.app } } },
    modelAdapter: "bun",
  });
  runtime.register(
    store.sql("db", { schema: auditSchema([KEY], { tenancy }).schema, classify: CLASSIFY }),
  );
  return {
    runtime,
    async close() {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await runtime.close();
      await database.drop();
    },
  };
}

const variants = [
  { name: "pglite", open: pgliteCase },
  ...(OKE_TEST_POSTGRES_URL
    ? (["rls", "column"] as const).map((tenancy) => ({
        name: `postgres, ${tenancy} tenancy`,
        open: () => postgresCase(tenancy),
      }))
    : []),
];

type Table = {
  insert(row: object, options?: object): Promise<unknown>;
  update(options: object): Promise<unknown>;
};

for (const variant of variants) {
  describe(`Console audit log, ${variant.name}`, () => {
    let box: Case;
    const write = (user: string, tenant: string) => {
      const root = box.runtime.model("db") as unknown as {
        with(values: object): { for(input: object): { invoices: Table } };
      };
      return root
        .with({ principal: user, kind: "user", scopes: [], surface: "http" })
        .for({ tenantId: tenant }).invoices;
    };

    beforeAll(async () => {
      box = await variant.open();
      await box.runtime.startModels();
      await write("u1", "a").insert({ title: "one" }, { returning: false });
      await write("u2", "b").insert({ title: "two" }, { returning: false });
      await write("u1", "a").update({ where: { title: "one" }, set: { title: "uno" } });
    }, 90_000);

    afterAll(async () => {
      await box?.close();
    });

    const read = (filters = {}, limit?: number) =>
      readAuditLog(box.runtime, filters, {
        ...OPERATOR,
        ...(limit !== undefined ? { limit } : {}),
      });
    const summary = async (filters = {}) =>
      (await read(filters)).entries.map((e) => `${e.principal} ${e.op} ${e.tenant}`);

    test("newest first, across tenants, with the recorded tables", async () => {
      const page = await read();
      expect(page.enabled).toBe(true);
      expect([...page.tables].sort()).toEqual(["invoices", "order_lines", "plans"]);
      expect(await summary()).toEqual(["u1 update a", "u2 insert b", "u1 insert a"]);
      expect(page.entries[0]!.changes).toEqual({ title: ["one", "uno"] });
      expect(page.next).toBeUndefined();
    });

    test("filters by table, person, tenant, operation and period", async () => {
      expect(await summary({ person: "u2" })).toEqual(["u2 insert b"]);
      expect(await summary({ tenant: "a", op: "insert" })).toEqual(["u1 insert a"]);
      expect(await summary({ table: "plans" })).toEqual([]);
      expect(await summary({ from: "2100-01-01T00:00:00Z" })).toEqual([]);
      expect(await summary({ to: "2100-01-01T00:00:00Z", person: "u1" })).toHaveLength(2);
    });

    test("keyset pages by id", async () => {
      const first = await read({}, 2);
      expect(first.entries).toHaveLength(2);
      const rest = await read({ before: first.next }, 2);
      expect(rest.entries.map((e) => e.op)).toEqual(["insert"]);
      expect(rest.next).toBeUndefined();
    });

    test("a row's history is its table, key and tenant", async () => {
      const newest = (await read({ tenant: "a" })).entries[0]!;
      const row = { id: Number(newest.rowKey), tenant_id: "a" };
      const history = await readRowHistory(
        box.runtime,
        { ref: "sql:db", table: "invoices", row, tenant: "b" },
        OPERATOR,
      );
      // The row's own tenant wins over the selected one.
      expect(history.entries.map((e) => e.op)).toEqual(["update", "insert"]);
      const unknown = await readRowHistory(
        box.runtime,
        { ref: "sql:db", table: "oke_audit", row },
        OPERATOR,
      );
      expect(unknown.enabled).toBe(false);
    });

    test("an edit and a delete from the data browser record the operator", async () => {
      const id = Number((await read({ tenant: "b" })).entries[0]!.rowKey);
      const at = { ref: "sql:db", child: "invoices", tenant: "b", ...OPERATOR } as const;
      await editStore(
        box.runtime,
        null,
        { ...at, id: String(id), patch: { title: "dos" } },
        { production: false, dryRun: false },
      );
      await deleteStore(box.runtime, { ...at, ids: [String(id)] });
      const [removed, edited] = (await read({ tenant: "b" })).entries;
      expect(removed).toMatchObject({
        op: "delete",
        rowKey: String(id),
        principal: "operator:test",
      });
      expect(edited).toMatchObject({
        op: "update",
        principal: "operator:test",
        changes: { title: ["two", "dos"] },
      });
    });

    test("a column the log holds in the clear is masked when it is tagged personal", async () => {
      const root = box.runtime.model("db") as unknown as {
        with(values: object): { for(input: object): { plans: Table } };
      };
      await root
        .with({ principal: "u3", kind: "user", scopes: [], surface: "http" })
        .for({ tenantId: "a" })
        .plans.insert({ name: "u3@acme.test" }, { returning: false });
      const newest = async (revealPii: boolean) =>
        (await readAuditLog(box.runtime, { person: "u3" }, { ...OPERATOR, revealPii })).entries[0]!
          .changes;
      expect(await newest(false)).toMatchObject({ name: "[redacted]" });
      expect(await newest(true)).toMatchObject({ name: "u3@acme.test" });
    });

    test("a typed write is recorded under the operator, and a preview is not", async () => {
      // The tests above deleted the seeded row of `b`.
      await write("u2", "b").insert({ title: "two" }, { returning: false });
      const rows = async () =>
        (await queryStore(box.runtime, null, { ref: "sql:db", child: "invoices", ...OPERATOR }))
          .rows;
      const before = [await rows(), await read()];
      const update = (preview: boolean) =>
        runStoreSql(box.runtime, "sql:db", "UPDATE invoices SET title = 'typed'", {
          tenant: "b",
          preview,
          ...OPERATOR,
        });
      if (variant.name !== "postgres, rls tenancy") {
        await expect(update(false)).rejects.toThrow(
          variant.name === "pglite" ? "needs PostgreSQL" : "column or composite tenancy",
        );
        expect([await rows(), await read()]).toEqual(before);
        return;
      }
      expect((await update(true)).affected).toBe(1);
      expect([await rows(), await read()]).toEqual(before);
      expect((await update(false)).affected).toBe(1);
      expect((await read()).entries[0]).toMatchObject({
        op: "update",
        tenant: "b",
        principal: "operator:test",
        changes: { title: ["two", "typed"] },
      });
    });
  });
}

describe("Console audit log, no audit()", () => {
  test("says it is not enabled", async () => {
    const runtime = createStoreRuntime({ drivers: { sql: pgliteDriver, ...memoryDrivers } });
    expect(await readAuditLog(runtime, {}, OPERATOR)).toEqual({
      enabled: false,
      tables: [],
      entries: [],
    });
    await runtime.close();
  });
});
