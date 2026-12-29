/**
 * `audit()`: the declaration, and what PostgreSQL records. The database cases
 * need `OKE_TEST_POSTGRES_URL` (an admin login, PostgreSQL 16 or later): the
 * logins `okm roles apply` creates, and the schema applied with `okm generate`
 * and `okm migrate apply`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { connect } from "okmodel/pg/bun";
import { table, t } from "okmodel/pg";
import { open as openPglite } from "okmodel/pg/pglite";
import { sessionSettings } from "okmodel/session";
import { testing } from "okmodel/testing";

import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { okeTables } from "../../tables/index.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { auditSchema, type AuditFixtureOptions } from "./audit.fixture.ts";
import { audit } from "./audit.ts";
import { store } from "./declare.ts";
import { prunesAudit } from "./okmodel-schema.ts";
import { createStoreRuntime } from "./runtime.ts";
import { okeSession, sessionAsRole } from "./session.ts";

const KEY = "audit-test-context-key-0123456789abcdefgh";
const session = okeSession({ keys: [KEY] });
const things = table("things", {
  id: t.identity(),
  mail: t.text().sensitive(),
  pin: t.text().hidden(),
});

const refused = (run: () => unknown) =>
  expect(run).toThrow(expect.objectContaining({ code: 1126 }));

describe("audit()", () => {
  test("one table, a function, three triggers per table, and the prune function", () => {
    const trail = audit(session, [things]);
    expect(trail.tables.map((x) => x.name)).toEqual(["oke_audit"]);
    expect(trail.functions.map((x) => x.name)).toEqual(["oke_audit_record", "oke_audit_prune"]);
    expect(trail.triggers.map((x) => x.name)).toEqual([
      "oke_audit_insert",
      "oke_audit_update",
      "oke_audit_delete",
    ]);
  });

  test('keep: "forever" declares no prune function', () => {
    const trail = audit(session, [things], { keep: "forever" });
    expect(trail.functions.map((x) => x.name)).toEqual(["oke_audit_record"]);
    expect(prunesAudit(auditSchema([KEY], { audit: { keep: "forever" } }).schema)).toBe(false);
    expect(prunesAudit(auditSchema([KEY]).schema)).toBe(true);
  });

  test("an unsigned session is refused", () => {
    const unsigned = sessionSettings({ principal: { name: "app.principal", type: "text" } });
    refused(() => audit(unsigned as never, [things]));
  });

  test("engine tables, tables without a primary key and repeats are refused by name", () => {
    refused(() => audit(session, [okeTables[0]!]));
    refused(() => audit(session, []));
    refused(() => audit(session, [things, things]));
    const bare = table("bare", { name: t.text() });
    expect(() => audit(session, [bare])).toThrow('table "bare" has no primary key');
  });

  test("keep and reveal are checked", () => {
    for (const keep of ["13 month s", "0 days", "1 hour", "; drop table x", ""]) {
      refused(() => audit(session, [things], { keep: keep as never }));
    }
    refused(() => audit(session, [things], { reveal: { nothing: ["mail"] } }));
    refused(() => audit(session, [things], { reveal: { things: ["nothing"] } }));
    refused(() => audit(session, [things], { reveal: { things: ["pin"] } }));
    refused(() => audit(session, [things], { keeps: "1 day" } as never));
    expect(
      audit(session, [things], { keep: "90 days", reveal: { things: ["mail"] } }),
    ).toBeDefined();
  });
});

interface Table {
  insert(rows: object | object[], options?: object): Promise<unknown>;
  upsert(row: object, options: object): Promise<unknown>;
  update(options: object): Promise<unknown>;
  delete(options: object): Promise<unknown>;
}
type Client = {
  connected: Promise<void>;
  close(): Promise<void>;
  with(values: object): Client;
  for(input: { tenantId: string }): Client;
  unscoped(reason: string): Client;
  tx<R>(fn: (tx: Client) => Promise<R>): Promise<R>;
  invoices: Table;
  orderLines: Table;
  plans: Table;
};

interface Row {
  id: number;
  tenant: string | null;
  principal: string;
  kind: string | null;
  actor: string | null;
  surface: string | null;
  request: string | null;
  login: string;
  table_name: string;
  op: string;
  row_key: string;
  changes: Record<string, unknown>;
}

const FIXTURE = new URL("./audit.fixture.ts", import.meta.url).pathname;
const schemaSource = (
  options: AuditFixtureOptions,
) => `import { auditSchema } from ${JSON.stringify(FIXTURE)};
export const appSchema = auditSchema([process.env.OKE_CONTEXT_KEY], {
  ...${JSON.stringify(options)},
  ...(process.env.AUDIT_EVOLVED === "1" ? { evolved: true } : {}),
  ...(process.env.AUDIT_RENAMED === "1" ? { renamed: true } : {}),
}).schema;
`;

const open = (url: string, options: AuditFixtureOptions, catalogDir: string, role?: string) => {
  const { schema, session: signed } = auditSchema([KEY], options);
  return connect(url, {
    schema,
    session: role === undefined ? signed : sessionAsRole(signed, role),
    catalogDir,
  } as never) as unknown as Client;
};

const USER = { principal: "u1", kind: "user", scopes: [], surface: "http", request: "req-1" };

for (const tenancy of ["rls", "column"] as const) {
  describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(`audit() on PostgreSQL, ${tenancy}`, () => {
    const fixture = { tenancy };
    let database: SignedPostgres;
    let client: Client;
    let admin: Bun.SQL;
    let app: Bun.SQL;

    const as = (values: object = USER, tenant = "a") =>
      client.with(values).for({ tenantId: tenant });
    const log = async () =>
      (await admin.unsafe(`SELECT * FROM oke.oke_audit ORDER BY id`)) as unknown as Row[];
    const clear = async () => {
      await admin.unsafe(
        `TRUNCATE invoices, order_lines, plans, oke.oke_audit RESTART IDENTITY CASCADE`,
      );
    };
    const invoice = async (title = "one", extra: object = {}) => {
      await as().invoices.insert({ title, ...extra }, { returning: false });
    };

    beforeAll(async () => {
      database = await signedPostgres(OKE_TEST_POSTGRES_URL!, schemaSource(fixture), {
        OKE_CONTEXT_KEY: KEY,
      });
      client = open(database.urls.app, fixture, database.catalogDir);
      await client.connected;
      admin = new Bun.SQL(database.adminUrl, { max: 1 });
      app = new Bun.SQL(database.urls.app, { max: 1 });
    }, 90_000);

    afterAll(async () => {
      await client?.close();
      await admin?.close();
      await app?.close();
      await database?.drop();
    });

    test("an insert holds the row, redacted, without generated and bytea columns", async () => {
      await clear();
      await invoice("one", { total: 5, mail: "a@b.co", iban: "SA1", scan: new Uint8Array([1, 2]) });
      const [row, ...rest] = await log();
      expect(rest).toEqual([]);
      expect(row).toMatchObject({
        tenant: "a",
        principal: "u1",
        kind: "user",
        actor: null,
        surface: "http",
        request: "req-1",
        login: database.names.app,
        table_name: "invoices",
        op: "insert",
        row_key: "1",
      });
      expect(row!.changes).toEqual({
        id: 1,
        tenant_id: "a",
        title: "one",
        total: 5,
        mail: "[redacted]",
        iban: "[redacted]",
      });
    });

    test("an update holds changed columns as [before, after]; no change writes no row", async () => {
      await clear();
      await invoice("one", { mail: "a@b.co" });
      await as().invoices.update({ where: { id: 1 }, set: { title: "one" } });
      expect(await log()).toHaveLength(1);
      await as().invoices.update({ where: { id: 1 }, set: { title: "two", mail: "c@d.co" } });
      const rows = await log();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ op: "update", row_key: "1" });
      expect(rows[1]!.changes).toEqual({ title: ["one", "two"], mail: "[redacted]" });
    });

    test("a delete holds the row", async () => {
      await clear();
      await invoice();
      await as().invoices.delete({ where: { id: 1 } });
      expect((await log())[1]).toMatchObject({
        op: "delete",
        row_key: "1",
        changes: { title: "one", mail: "[redacted]" },
      });
    });

    test("a composite key is a JSON array; a changed key is a delete and an insert", async () => {
      await clear();
      await invoice();
      await invoice("two");
      await as().orderLines.insert({ orderId: 1, lineNo: 7, qty: 1 }, { returning: false });
      expect((await log()).at(-1)).toMatchObject({ table_name: "order_lines", row_key: "[1, 7]" });
      await admin.unsafe(`UPDATE order_lines SET order_id = 2`);
      const moved = (await log()).slice(-2);
      expect(moved.map((r) => [r.op, r.row_key, r.tenant])).toEqual([
        ["delete", "[1, 7]", "a"],
        ["insert", "[2, 7]", "a"],
      ]);
    });

    test("a cascade delete records the children", async () => {
      await clear();
      await invoice();
      await as().orderLines.insert({ orderId: 1, lineNo: 1, qty: 1 }, { returning: false });
      await as().invoices.delete({ where: { id: 1 } });
      const deleted = (await log()).filter((r) => r.op === "delete");
      expect(deleted.map((r) => [r.table_name, r.principal]).sort()).toEqual([
        ["invoices", "u1"],
        ["order_lines", "u1"],
      ]);
    });

    test("an upsert that hits a row is an update", async () => {
      await clear();
      await as().plans.insert({ name: "basic" }, { returning: false });
      await admin.unsafe(
        `INSERT INTO plans (id, name) OVERRIDING SYSTEM VALUE VALUES (1, 'pro'), (50, 'max')
         ON CONFLICT (id) DO UPDATE SET name = excluded.name`,
      );
      const rows = (await log()).slice(1);
      expect(rows.map((r) => [r.op, r.row_key]).sort()).toEqual([
        ["insert", "50"],
        ["update", "1"],
      ]);
    });

    // Column tenancy signs no tenant: a row with no tenant column has none.
    test("a shared table takes the signed tenant", async () => {
      await clear();
      await as(USER, "b").plans.insert({ name: "basic" }, { returning: false });
      expect((await log())[0]).toMatchObject({
        tenant: tenancy === "rls" ? "b" : null,
        table_name: "plans",
      });
    });

    test("a system job, and an operator through the Console's login", async () => {
      await clear();
      const job = { principal: "system:nightly", kind: "system", scopes: [], surface: "worker" };
      await as(job).invoices.insert({ title: "job" }, { returning: false });
      const console_ = open(
        database.urls.console,
        fixture,
        database.catalogDir,
        database.names.app,
      );
      await console_.connected;
      try {
        const operator = {
          principal: "op1",
          kind: "operator",
          scopes: [],
          surface: "console",
          actor: "op1",
        };
        await console_
          .with(operator)
          .for({ tenantId: "a" })
          .invoices.insert({ title: "edit" }, { returning: false });
      } finally {
        await console_.close();
      }
      expect((await log()).map((r) => [r.principal, r.kind, r.actor, r.login])).toEqual([
        ["system:nightly", "system", null, database.names.app],
        ["op1", "operator", "op1", database.names.console],
      ]);
    });

    test("a write with no context has an empty principal and the login's name", async () => {
      await clear();
      await admin.unsafe(`INSERT INTO invoices (tenant_id, title) VALUES ('z', 'raw')`);
      expect((await log())[0]).toMatchObject({
        principal: "",
        kind: null,
        tenant: "z",
        login: new URL(database.adminUrl).username,
      });
    });

    test("a forged context is refused and the write fails", async () => {
      await clear();
      const forged = app.begin(async (sql) => {
        await sql.unsafe(`SELECT set_config('okm.ctx', '{"s":{"principal":"root"}}', true)`);
        await sql.unsafe(`INSERT INTO plans (name) VALUES ('x')`);
      });
      await expect(forged).rejects.toThrow("the session context was refused");
      expect(await log()).toEqual([]);
      expect(await admin.unsafe(`SELECT count(*)::int AS n FROM plans`)).toEqual([{ n: 0 }]);
    });

    test("a rolled-back transaction leaves nothing", async () => {
      await clear();
      await expect(
        as().tx(async (tx) => {
          await tx.invoices.insert({ title: "gone" }, { returning: false });
          throw new Error("undo");
        }),
      ).rejects.toThrow("undo");
      expect(await log()).toEqual([]);
    });

    test("5,000 rows in one insert are 5,000 audit rows", async () => {
      await clear();
      await as().invoices.insert(
        Array.from({ length: 5_000 }, (_, i) => ({ title: `t${i}` })),
        { returning: false },
      );
      expect(await admin.unsafe(`SELECT count(*)::int AS n FROM oke.oke_audit`)).toEqual([
        { n: 5_000 },
      ]);
    }, 30_000);

    test("the app login cannot read or change the log, the triggers, or call the function", async () => {
      await clear();
      await invoice();
      for (const statement of [
        `SELECT * FROM oke.oke_audit`,
        `INSERT INTO oke.oke_audit (login, table_name, op, row_key, changes) VALUES ('x','x','x','1','{}')`,
        `DELETE FROM oke.oke_audit`,
        `UPDATE oke.oke_audit SET principal = 'x'`,
        `TRUNCATE oke.oke_audit`,
        `ALTER TABLE invoices DISABLE TRIGGER oke_audit_insert`,
        `DROP TRIGGER oke_audit_insert ON invoices`,
        `SELECT oke.oke_audit_record()`,
      ]) {
        await expect(Promise.resolve(app.unsafe(statement))).rejects.toThrow(
          /permission denied|must be owner|trigger functions can only be called/,
        );
      }
      expect(await log()).toHaveLength(1);
    });

    test("prune deletes a batch older than keep, from two instances at once", async () => {
      await clear();
      await admin.unsafe(`INSERT INTO oke.oke_audit (at, login, table_name, op, row_key, changes)
        SELECT now() - interval '14 months', 'x', 'invoices', 'insert', g::text, '{}'
        FROM generate_series(1, 15000) g`);
      await invoice();
      const other = new Bun.SQL(database.urls.app, { max: 1 });
      try {
        const prune = async (sql: Bun.SQL) =>
          ((await sql.unsafe(`SELECT oke.oke_audit_prune() AS n`)) as { n: number }[])[0]!.n;
        const counts = await Promise.all([prune(app), prune(other)]);
        expect(counts.reduce((a, b) => a + b)).toBe(15_000);
        expect(Math.max(...counts)).toBeLessThanOrEqual(10_000);
        expect(await prune(app)).toBe(0);
      } finally {
        await other.close();
      }
      expect(await log()).toHaveLength(1);
    }, 30_000);

    test("a started store prunes on the app login, and stops", async () => {
      await clear();
      await admin.unsafe(`INSERT INTO oke.oke_audit (at, login, table_name, op, row_key, changes)
        VALUES (now() - interval '14 months', 'x', 'invoices', 'insert', '1', '{}')`);
      const runtime = createStoreRuntime({
        drivers: { sql: postgresDriver },
        sqlUrl: database.urls.app,
        modelAdapter: "bun",
      });
      runtime.register(store.sql("db", { schema: auditSchema([KEY], fixture).schema }));
      const cwd = process.cwd();
      // `connect()` reads the app's `.okm` folder from the working directory.
      process.chdir(database.root);
      try {
        await runtime.startModels();
        while ((await log()).length > 0) await Bun.sleep(5);
      } finally {
        await runtime.close();
        process.chdir(cwd);
      }
    });

    test("generate again gives no second migration", async () => {
      const files = () => readdir(join(database.root, "migrations"));
      const before = await files();
      await database.generate("again", { OKE_CONTEXT_KEY: KEY });
      expect(await files()).toEqual(before);
    }, 30_000);

    test("new columns, and a renamed table: the function follows", async () => {
      await clear();
      // `bills` under column tenancy; see `renamed` in the fixture.
      const renamed = tenancy === "column";
      const env = {
        OKE_CONTEXT_KEY: KEY,
        AUDIT_EVOLVED: "1",
        AUDIT_RENAMED: renamed ? "1" : "0",
      };
      await database.generate(
        "evolve",
        env,
        renamed ? ["--ack", "OKM1523=the test renames a table"] : [],
      );
      // OKModel 0.12.4 refuses its own `revoke … from public` without the flag.
      await database.apply(env, ["--allow-protected"]);
      const name = renamed ? "bills" : "invoices";
      await admin.unsafe(
        `INSERT INTO ${name} (tenant_id, title, memo, tax_number) VALUES ('a', 'next', 'hi', '300')`,
      );
      expect((await log())[0]).toMatchObject({
        table_name: name,
        changes: { title: "next", memo: "hi", tax_number: "[redacted]" },
      });
    }, 60_000);
  });
}

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("audit() with reveal", () => {
  let database: SignedPostgres;
  let admin: Bun.SQL;

  beforeAll(async () => {
    database = await signedPostgres(
      OKE_TEST_POSTGRES_URL!,
      schemaSource({ audit: { reveal: { invoices: ["mail"] }, keep: "1 day" } }),
      { OKE_CONTEXT_KEY: KEY },
    );
    admin = new Bun.SQL(database.adminUrl, { max: 1 });
  }, 90_000);

  afterAll(async () => {
    await admin?.close();
    await database?.drop();
  });

  test("a revealed sensitive column shows its values; keep is in the prune body", async () => {
    await admin.unsafe(`INSERT INTO invoices (tenant_id, title, mail) VALUES ('a', 'x', 'a@b.co')`);
    await admin.unsafe(`UPDATE invoices SET mail = 'c@d.co', iban = 'SA2'`);
    const rows = (await admin.unsafe(`SELECT changes FROM oke.oke_audit ORDER BY id`)) as Row[];
    expect(rows.map((r) => r.changes)).toMatchObject([
      { mail: "a@b.co", iban: "[redacted]" },
      { mail: ["a@b.co", "c@d.co"], iban: "[redacted]" },
    ]);
    await admin.unsafe(`UPDATE oke.oke_audit SET at = now() - interval '2 days'`);
    expect(await admin.unsafe(`SELECT oke.oke_audit_prune() AS n`)).toEqual([{ n: 2 }]);
  });
});

describe("audit() on PGlite", () => {
  test("the triggers record, redacted, and the prune function answers", async () => {
    const harness = await testing(await openPglite(), { schema: auditSchema([KEY]).schema });
    try {
      const root = harness.db as unknown as Client;
      const log = harness.db as unknown as {
        with(claims: object): {
          unscoped(reason: string): { oke_audit: { find(options: object): Promise<object[]> } };
        };
      };
      const client = root.with(USER).for({ tenantId: "a" });
      await client.invoices.insert({ title: "one", mail: "a@b.co" }, { returning: false });
      await client.invoices.update({ where: { title: "one" }, set: { title: "two" } });
      const rows = await log
        .with({ ...USER, kind: "system" })
        .unscoped("test")
        .oke_audit.find({ orderBy: { id: "asc" }, limit: 10 });
      expect(rows).toMatchObject([
        { principal: "u1", tenant: "a", op: "insert", changes: { mail: "[redacted]" } },
        { principal: "u1", tenant: "a", op: "update", changes: { title: ["one", "two"] } },
      ]);
    } finally {
      await harness.close();
    }
  }, 30_000);
});
