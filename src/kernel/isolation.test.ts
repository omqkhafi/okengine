/**
 * Tenant isolation on the OKModel path, proven on a database that enforces it.
 *
 * One file, two drivers: every check runs on PGlite (in-process) and, with
 * `OKE_TEST_POSTGRES_URL`, on real PostgreSQL (the CI `postgres · <major>` job runs
 * every suite that reads it, this one included). The checks are the same; only the
 * way a login is entered differs:
 *
 * - **postgres**: three real logins, as in production. The tables belong to the admin
 *   (the migration role's stand-in); `app` has DML only and no `BYPASSRLS`; `console`
 *   has `BYPASSRLS` and DML, no DDL.
 * - **pglite**: one in-process connection, so the same roles are entered with
 *   `SET ROLE` on it. What a login cannot do cannot be undone there from inside the
 *   session, except by the superuser that opened it, so the checks that rely on a
 *   separate login (`SET ROLE` to a stronger role, `RESET ROLE`) run on postgres only.
 *
 * The adversarial checks at the end (`SET app.tenant = …` from the app login itself)
 * are `test.todo`: an app role that can run SQL can set any setting, and nothing signs
 * the context yet. 6g (signed context, waits on OKModel 0.12.3) turns them on.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { schema, sql, table, t, raw, trusted } from "okmodel/pg";
import { connect as connectBun, open as openBun } from "okmodel/pg/bun";
import { connect as connectPglite, open as openPglite } from "okmodel/pg/pglite";
import { global, rlsTenancy } from "okmodel/tenancy";
import { sessionSettings } from "okmodel/session";
import { testing } from "okmodel/testing";
import "okmodel/policy";

import { memoryDrivers } from "../drivers/memory.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import { assertAppLogin } from "../elements/store/app-role.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { oke } from "./app.ts";
import { OKE_ERRORS, type OkeError } from "./errors.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { createFx } from "./fx.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";
import type { Effects } from "../manifest/types.ts";
import type { Trigger } from "./triggers.ts";

// ── The schema: tenant tables under rlsTenancy, owner and scope policies ──────

/** What the app hands the database for one transaction, besides the tenant. */
const session = sessionSettings({
  userId: { name: "app.user_id", type: "text" },
  scopeList: { name: "app.scopes", type: "text[]" },
});

/** A tenant table with no policy of its own: the tenant policy is all there is. */
const notes = table("notes", { id: t.identity(), title: t.text() });

/**
 * A tenant table with an owner policy and a scope policy. Both are restrictive: on a
 * tenant table a permissive policy would OR with the tenant policy and widen it.
 * A row is visible to `userId` only when it is theirs, and a row that names a
 * `scope` only to a caller that holds it.
 */
const docs = table(
  "docs",
  { id: t.identity(), title: t.text(), ownerId: t.text(), scope: t.text().nullable() },
  {
    policies: () => ({
      owner: {
        for: "all",
        as: "restrictive",
        to: "public",
        using: { ownerId: session.handles.userId },
      },
      scope: {
        for: "all",
        as: "restrictive",
        to: "public",
        using: sql`("scope" is null or (select coalesce(nullif(current_setting('app.scopes', true), ''), '{}')::text[]) @> array["scope"])`,
      },
    }),
  },
);

/** A table every tenant shares. */
const plans = table("plans", { id: t.identity(), name: t.text() }, { tenancy: global("shared") });

const appSchema = schema({
  tables: [notes, docs, plans],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
});

// ── One database per driver ───────────────────────────────────────────────────

type Role = "app" | "console";
type Cell = unknown;

/** The database a variant runs on, and the ways in. */
interface Db {
  readonly name: "pglite" | "postgres";
  /** The role names, suffixed so a shared server never meets another suite's. */
  readonly roles: Readonly<Record<Role, string>>;
  /** `connect` for the OKModel client of the app login. */
  readonly connect: ModelConnect;
  /** Run one statement as `who`; every cell of every row, in column order. */
  run(who: Role | "admin", text: string): Promise<Cell[][]>;
  /** Run `statements` as `who` in one transaction, then roll it back (or commit on `true`). */
  inTx<T>(who: Role, fn: (run: (text: string) => Promise<Cell[][]>) => Promise<T>): Promise<T>;
  /** The app login's URL (postgres only). */
  readonly appUrl: string | undefined;
  close(): Promise<void>;
}

const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 8);

/** A role per kind of work: DML for the app (under RLS) and the Console (past it). */
function roleStatements(names: Record<Role, string>): readonly string[] {
  return [
    `GRANT USAGE ON SCHEMA public TO "${names.app}", "${names.console}"`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${names.app}", "${names.console}"`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${names.app}", "${names.console}"`,
  ];
}

const rowsOf = (rows: readonly unknown[]): Cell[][] =>
  rows.map((row) => (Array.isArray(row) ? (row as Cell[]) : Object.values(row as object)));

async function openPgliteDb(): Promise<Db> {
  const pool = await openPglite();
  const harness = await testing(pool, { schema: appSchema });
  const id = suffix();
  const roles = { app: `oke_app_${id}`, console: `oke_console_${id}` } as const;
  await pool.execute(`CREATE ROLE "${roles.app}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await pool.execute(`CREATE ROLE "${roles.console}" NOLOGIN NOSUPERUSER BYPASSRLS`);
  for (const statement of roleStatements(roles)) await pool.execute(statement);
  // The one connection is the app login: everything runs as it unless a check says otherwise.
  await pool.execute(`SET ROLE "${roles.app}"`);
  const as = async (who: Role | "admin", text: string) => {
    const target = who === "admin" ? "NONE" : `"${roles[who]}"`;
    await pool.execute(who === "admin" ? "RESET ROLE" : `SET ROLE ${target}`);
    try {
      return rowsOf((await pool.execute(text)).rows);
    } finally {
      await pool.execute(`SET ROLE "${roles.app}"`);
    }
  };
  const connect: ModelConnect = (_url, options) =>
    connectPglite(pool as never, options as never) as unknown;
  return {
    name: "pglite",
    roles,
    connect,
    appUrl: undefined,
    run: as,
    async inTx(who, fn) {
      await pool.execute(`SET ROLE "${roles[who]}"`);
      await pool.execute("BEGIN");
      try {
        return await fn(async (text) => rowsOf((await pool.execute(text)).rows));
      } finally {
        await pool.execute("ROLLBACK").catch(() => undefined);
        await pool.execute(`SET ROLE "${roles.app}"`);
      }
    },
    async close() {
      await pool.execute("RESET ROLE").catch(() => undefined);
      await harness.close().catch(() => undefined);
      await pool.close().catch(() => undefined);
    },
  };
}

async function openPostgresDb(): Promise<Db> {
  const base = OKE_TEST_POSTGRES_URL!;
  const id = suffix();
  // Its own database, made and dropped here (not `isolatedPostgres`, whose `afterAll` is
  // registered where it is called: inside a hook that is the wrong scope).
  const name = `oke_iso_${process.pid}_${id}`;
  const url = new URL(base);
  url.pathname = `/${name}`;
  const database = {
    url: url.toString(),
    drop: () => onServer(base, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`),
  };
  async function onServer(target: string, ...statements: string[]) {
    const admin = new Bun.SQL(target, { max: 1 });
    try {
      for (const statement of statements) await admin.unsafe(statement);
    } finally {
      await admin.close();
    }
  }
  await onServer(base, `CREATE DATABASE "${name}"`);
  const harness = await testing(openBun({ url: database.url }), { schema: appSchema });
  const roles = { app: `oke_app_${id}`, console: `oke_console_${id}` } as const;
  const password = `pw${crypto.randomUUID().replaceAll("-", "")}`;
  const urls = {} as Record<Role, string>;
  await onServer(
    database.url,
    `CREATE ROLE "${roles.app}" LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${password}'`,
    `CREATE ROLE "${roles.console}" LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '${password}'`,
    ...roleStatements(roles),
  );
  for (const role of ["app", "console"] as const) {
    const url = new URL(database.url);
    url.username = roles[role];
    url.password = password;
    urls[role] = url.toString();
  }
  const withSql = async <T>(url: string, fn: (sql: Bun.SQL) => Promise<T>) => {
    const sql = new Bun.SQL(url, { max: 1 });
    try {
      return await fn(sql);
    } finally {
      await sql.close();
    }
  };
  const connect: ModelConnect = (_url, options) =>
    connectBun(urls.app, options as never) as unknown;
  return {
    name: "postgres",
    roles,
    connect,
    appUrl: urls.app,
    run: (who, text) =>
      withSql(who === "admin" ? database.url : urls[who], async (sql) =>
        rowsOf(await sql.unsafe(text).values()),
      ),
    inTx: <T>(who: Role, fn: (run: (text: string) => Promise<Cell[][]>) => Promise<T>) =>
      withSql(urls[who], async (sql) => {
        const rollback = new Error("rollback");
        try {
          return await sql.begin(async (tx) => {
            const result = await fn(async (text) => rowsOf(await tx.unsafe(text).values()));
            // The caller's own errors propagate; the transaction itself never commits.
            (rollback as Error & { result?: unknown }).result = result;
            throw rollback;
          });
        } catch (error) {
          if (error === rollback) return (rollback as Error & { result?: T }).result as never;
          throw error;
        }
      }),
    async close() {
      await harness.close().catch(() => undefined);
      await database.drop();
      await onServer(
        base,
        `DROP ROLE IF EXISTS "${roles.app}"`,
        `DROP ROLE IF EXISTS "${roles.console}"`,
      );
    },
  };
}

const variants: { readonly name: "pglite" | "postgres"; readonly open: () => Promise<Db> }[] = [
  { name: "pglite", open: openPgliteDb },
  ...(OKE_TEST_POSTGRES_URL === undefined
    ? []
    : [{ name: "postgres" as const, open: openPostgresDb }]),
];
if (OKE_TEST_POSTGRES_URL === undefined) {
  console.log("skip: isolation on real postgres (set OKE_TEST_POSTGRES_URL)");
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The tenant-scoped, session-carrying client the way the runtime derives it. */
type Client = {
  for(input: { tenantId: string }): Scoped;
  unscoped(reason: string): Scoped;
  close(): Promise<void>;
  connected: Promise<void>;
  with: unknown;
};
type Scoped = {
  with(values: { userId?: string; scopeList?: string[] }): Scoped;
  notes: Table;
  docs: Table;
  plans: Table;
  tx<R>(fn: (tx: Scoped) => Promise<R>): Promise<R>;
};
type Table = {
  find(options: object): Promise<Record<string, unknown>[]>;
  count(options: object): Promise<number>;
  insert(row: object): Promise<Record<string, unknown>>;
  update(options: object): Promise<unknown>;
  delete(options: object): Promise<unknown>;
};

async function refusal(
  run: () => PromiseLike<unknown>,
): Promise<(Error & { code?: unknown }) | undefined> {
  try {
    await run();
  } catch (error) {
    return error as Error & { code?: unknown };
  }
  return undefined;
}

const count = async (db: Db, who: Role | "admin", table: string): Promise<number> =>
  Number((await db.run(who, `SELECT count(*)::int FROM ${table}`))[0]![0]);

/** Rows in `docs` and `notes` as the admin sees them, to compare after an attack. */
const everything = async (db: Db) =>
  (await db.run("admin", `SELECT "tenantId", id, title FROM notes ORDER BY id`)).map((r) =>
    r.join("|"),
  );

/** Empty every table between checks. */
async function wipe(db: Db): Promise<void> {
  await db.run("admin", `TRUNCATE notes, docs, plans RESTART IDENTITY`);
}

// ── The suite, per driver ─────────────────────────────────────────────────────

for (const variant of variants) {
  describe(`isolation — ${variant.name}`, () => {
    let db: Db;
    let client: Client;

    beforeAll(async () => {
      db = await variant.open();
      client = (await db.connect(undefined, {
        schema: appSchema,
        session,
      })) as unknown as Client;
      await client.connected;
    }, 60_000);

    afterAll(async () => {
      await client?.close();
      await db?.close();
    });

    beforeEach(async () => {
      await wipe(db);
    });

    const tenant = (id: string) => client.for({ tenantId: id });
    const as = (tenantId: string, userId: string, scopes: string[] = []) =>
      client.for({ tenantId }).with({ userId, scopeList: scopes });

    // ── The tenant scope ─────────────────────────────────────────────────────

    describe("the tenant scope", () => {
      test("a client with no tenant carries no tenant table, and a global one works", async () => {
        const root = client as unknown as Record<string, unknown>;
        expect(root["notes"]).toBeUndefined();
        expect(root["docs"]).toBeUndefined();
        expect(root["plans"]).toBeDefined();
      });

      test("for() without with(): an owner-policy table returns 0 rows although the tenant has some", async () => {
        await as("a", "u1").docs.insert({ title: "mine", ownerId: "u1" });
        expect(await count(db, "admin", "docs")).toBe(1);
        // `for()` fills the tenant; no `with()` means no user: the owner policy sees nobody.
        expect(await tenant("a").docs.find({ limit: 10 })).toEqual([]);
        expect(await tenant("a").docs.count({})).toBe(0);
        // And a write without a user cannot name an owner it does not have.
        const refused = await refusal(() =>
          tenant("a").docs.insert({ title: "ghost", ownerId: "u1" }),
        );
        expect(refused).toBeDefined();
        expect(await count(db, "admin", "docs")).toBe(1);
      });

      test("another tenant reads nothing: find, count, one table or the other", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("a").notes.insert({ title: "a-2" });
        await as("a", "u1").docs.insert({ title: "a-doc", ownerId: "u1" });
        expect((await tenant("a").notes.find({ limit: 10 })).map((r) => r["title"])).toEqual([
          "a-1",
          "a-2",
        ]);
        expect(await tenant("b").notes.find({ limit: 10 })).toEqual([]);
        expect(await tenant("b").notes.count({})).toBe(0);
        // Same user id, other tenant: the owner policy is not the tenant policy.
        expect(await as("b", "u1").docs.find({ limit: 10 })).toEqual([]);
      });

      test("another tenant writes nothing: update and delete reach no row of A", async () => {
        const a = await tenant("a").notes.insert({ title: "keep" });
        await tenant("b").notes.update({ where: { id: a["id"] }, set: { title: "taken" } });
        await tenant("b").notes.delete({ where: { id: a["id"] } });
        expect(await everything(db)).toEqual([`a|${String(a["id"])}|keep`]);
      });

      test("a row written under a tenant carries that tenant, whatever the caller says", async () => {
        const row = await tenant("a").notes.insert({ title: "mine" });
        expect(row["tenantId"]).toBe("a");
        // The key is guarded: a caller cannot name another tenant's key in the row.
        const refused = await refusal(() =>
          tenant("a").notes.insert({ title: "smuggled", tenantId: "b" }),
        );
        expect(refused).toBeDefined();
        expect(await count(db, "admin", "notes")).toBe(1);
      });

      test("a global table is shared by every tenant", async () => {
        await tenant("a").plans.insert({ name: "free" });
        expect((await tenant("b").plans.find({ limit: 10 })).map((r) => r["name"])).toEqual([
          "free",
        ]);
      });

      test("the database enforces it with the predicate dropped: raw SQL as the app sees no row with no tenant set", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("b").notes.insert({ title: "b-1" });
        // The statement carries no tenant predicate; row-level security is all there is.
        expect(await count(db, "app", "notes")).toBe(0);
        const seen = await db.inTx("app", async (run) => {
          await run(`SELECT set_config('app.tenant', 'a', true)`);
          return run(`SELECT title FROM notes ORDER BY id`);
        });
        expect(seen).toEqual([["a-1"]]);
      });
    });

    // ── Owner and scope policies ─────────────────────────────────────────────

    describe("owner and scope policies", () => {
      test("an owner sees their rows in their tenant, and nobody else's", async () => {
        await as("a", "u1").docs.insert({ title: "u1-doc", ownerId: "u1" });
        await as("a", "u2").docs.insert({ title: "u2-doc", ownerId: "u2" });
        expect((await as("a", "u1").docs.find({ limit: 10 })).map((r) => r["title"])).toEqual([
          "u1-doc",
        ]);
        expect((await as("a", "u2").docs.find({ limit: 10 })).map((r) => r["title"])).toEqual([
          "u2-doc",
        ]);
        expect(await count(db, "admin", "docs")).toBe(2);
      });

      test("a user cannot write a row for another owner, or change or remove one", async () => {
        const mine = await as("a", "u1").docs.insert({ title: "mine", ownerId: "u1" });
        const forged = await refusal(() =>
          as("a", "u2").docs.insert({ title: "forged", ownerId: "u1" }),
        );
        expect(forged).toMatchObject({ kind: "forbidden", fieldReason: "policy" });
        await as("a", "u2").docs.update({ where: { id: mine["id"] }, set: { title: "taken" } });
        await as("a", "u2").docs.delete({ where: { id: mine["id"] } });
        expect(
          (await db.run("admin", `SELECT title, "ownerId" FROM docs`)).map((r) => r.join("|")),
        ).toEqual(["mine|u1"]);
      });

      test("a row that names a scope is visible only to a caller that holds it", async () => {
        // Seeded by the admin: the app login cannot write a row it could not read back.
        await db.run(
          "admin",
          `INSERT INTO docs ("tenantId", title, "ownerId", scope) VALUES
            ('a', 'open', 'u1', NULL), ('a', 'billing', 'u1', 'billing'), ('a', 'audit', 'u1', 'audit')`,
        );
        const titles = async (scopes: string[]) =>
          (await as("a", "u1", scopes).docs.find({ limit: 10, orderBy: { id: "asc" } })).map(
            (r) => r["title"],
          );
        expect(await titles([])).toEqual(["open"]);
        expect(await titles(["billing"])).toEqual(["open", "billing"]);
        expect(await titles(["billing", "audit"])).toEqual(["open", "billing", "audit"]);
        expect(await titles(["other"])).toEqual(["open"]);
      });

      test("a caller without the scope cannot write a row that names it", async () => {
        const refused = await refusal(() =>
          as("a", "u1", []).docs.insert({ title: "sneak", ownerId: "u1", scope: "audit" }),
        );
        expect(refused).toMatchObject({ kind: "forbidden", fieldReason: "policy" });
        expect(await count(db, "admin", "docs")).toBe(0);
      });

      test("the owner and the scope policies hold together with the tenant", async () => {
        await as("a", "u1", ["billing"]).docs.insert({
          title: "a-billing",
          ownerId: "u1",
          scope: "billing",
        });
        // Right user, right scope, wrong tenant.
        expect(await as("b", "u1", ["billing"]).docs.find({ limit: 10 })).toEqual([]);
      });
    });

    // ── Settings end with the transaction ────────────────────────────────────

    describe("settings end with the transaction", () => {
      const settings = () =>
        db.run(
          "app",
          `SELECT coalesce(current_setting('app.tenant', true), ''), coalesce(current_setting('app.unscoped', true), ''), coalesce(current_setting('app.user_id', true), ''), coalesce(current_setting('app.scopes', true), '')`,
        );
      const clean = [["", "", "", ""]];

      test("after a commit, a read, and a transaction", async () => {
        const scoped = as("a", "u1", ["billing"]);
        await scoped.docs.insert({ title: "x", ownerId: "u1" });
        expect(await settings()).toEqual(clean);
        await scoped.docs.find({ limit: 1 });
        expect(await settings()).toEqual(clean);
        await scoped.tx(async (tx) => {
          await tx.docs.insert({ title: "y", ownerId: "u1" });
        });
        expect(await settings()).toEqual(clean);
      });

      test("after an error", async () => {
        const scoped = as("a", "u1");
        const failed = await refusal(() => scoped.docs.insert({ title: "bad", ownerId: "u2" }));
        expect(failed).toBeDefined();
        expect(await settings()).toEqual(clean);
        const rolledBack = await refusal(() =>
          scoped.tx(async (tx) => {
            await tx.docs.insert({ title: "inside", ownerId: "u1" });
            throw new Error("boom");
          }),
        );
        expect(rolledBack?.message).toBe("boom");
        expect(await settings()).toEqual(clean);
        expect(await count(db, "admin", "docs")).toBe(0);
      });

      test("the next caller on the same connection does not inherit the last tenant or user", async () => {
        await as("a", "u1").docs.insert({ title: "a-1", ownerId: "u1" });
        await as("b", "u9").docs.insert({ title: "b-1", ownerId: "u9" });
        const [a, b] = await Promise.all([
          as("a", "u1").docs.find({ limit: 10 }),
          as("b", "u9").docs.find({ limit: 10 }),
        ]);
        expect(a.map((r) => r["title"])).toEqual(["a-1"]);
        expect(b.map((r) => r["title"])).toEqual(["b-1"]);
        expect(await settings()).toEqual(clean);
      });
    });

    // ── The roles ────────────────────────────────────────────────────────────

    describe("the roles", () => {
      test("oke_app sees no row without a tenant, and cannot turn row-level security off", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        expect(await count(db, "app", "notes")).toBe(0);
        // `row_security = off` is refused when a policy would apply, not honoured.
        const off = await refusal(() =>
          db.inTx("app", async (run) => {
            await run(`SET LOCAL row_security = off`);
            return run(`SELECT count(*) FROM notes`);
          }),
        );
        expect(off?.message).toMatch(/row-level security|row security/i);
        for (const statement of [
          `ALTER TABLE notes DISABLE ROW LEVEL SECURITY`,
          `ALTER TABLE notes NO FORCE ROW LEVEL SECURITY`,
          `DROP POLICY notes_tenant ON notes`,
          `CREATE POLICY open ON notes FOR ALL TO public USING (true)`,
        ]) {
          const refused = await refusal(() => db.run("app", statement));
          expect(refused?.message, statement).toMatch(/must be owner|permission denied/);
        }
        expect(await count(db, "app", "notes")).toBe(0);
      });

      test("oke_app cannot run DDL", async () => {
        for (const statement of [
          `CREATE TABLE intruder (id int)`,
          `ALTER TABLE notes ADD COLUMN x int`,
          `DROP TABLE notes`,
          `TRUNCATE notes`,
        ]) {
          const refused = await refusal(() => db.run("app", statement));
          expect(refused?.message, statement).toMatch(/permission denied|must be owner/);
        }
        expect(await count(db, "admin", "notes")).toBeGreaterThanOrEqual(0);
      });

      test("oke_app is not a superuser, not BYPASSRLS, and owns nothing", async () => {
        const [row] = await db.run(
          "admin",
          `SELECT rolsuper::int, rolbypassrls::int, (EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = r.oid AND c.relkind = 'r'))::int FROM pg_roles r WHERE rolname = '${db.roles.app}'`,
        );
        expect(row!.map(Number)).toEqual([0, 0, 0]);
      });

      test("oke_console sees every tenant", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("b").notes.insert({ title: "b-1" });
        await as("a", "u1").docs.insert({ title: "a-doc", ownerId: "u1" });
        expect(await count(db, "console", "notes")).toBe(2);
        expect(await count(db, "console", "docs")).toBe(1);
        expect(await count(db, "app", "notes")).toBe(0);
      });

      test("oke_console runs no DDL", async () => {
        for (const statement of [
          `CREATE TABLE intruder (id int)`,
          `ALTER TABLE notes ADD COLUMN x int`,
          `DROP TABLE notes`,
          `ALTER TABLE notes DISABLE ROW LEVEL SECURITY`,
        ]) {
          const refused = await refusal(() => db.run("console", statement));
          expect(refused?.message, statement).toMatch(/permission denied|must be owner/);
        }
      });

      test("the OKModel client refuses the console role, which bypasses RLS (OKM1707)", async () => {
        const console_ = (await (variant.name === "postgres"
          ? connectBun(
              (() => {
                const url = new URL(db.appUrl!);
                url.username = db.roles.console;
                return url.toString();
              })(),
              { schema: appSchema, session } as never,
            )
          : undefined)) as Client | undefined;
        if (console_ === undefined) return; // pglite: one connection, one role at a time
        try {
          await console_.connected;
          const refused = await refusal(() =>
            console_.for({ tenantId: "a" }).notes.find({ limit: 1 }),
          );
          expect(refused?.code).toBe("OKM1707");
        } finally {
          await console_.close();
        }
      });

      test.skipIf(variant.name !== "postgres")(
        "oke_app cannot become a stronger role",
        async () => {
          for (const statement of [
            `SET ROLE "${db.roles.console}"`,
            `SET ROLE postgres`,
            `SET SESSION AUTHORIZATION postgres`,
          ]) {
            const refused = await refusal(() => db.run("app", statement));
            expect(refused?.message, statement).toMatch(/permission denied/);
          }
        },
      );

      test.skipIf(variant.name !== "postgres")(
        "the runtime accepts the app login and refuses the admin one (OKE1114)",
        async () => {
          await expect(assertAppLogin(db.appUrl!)).resolves.toBeUndefined();
          const admin = new URL(db.appUrl!);
          admin.username = new URL(OKE_TEST_POSTGRES_URL!).username;
          admin.password = new URL(OKE_TEST_POSTGRES_URL!).password;
          const refused = await refusal(() => assertAppLogin(admin.toString()));
          expect(refused).toBeDefined();
        },
      );
    });

    // ── Through the real surfaces ────────────────────────────────────────────

    describe("through the kernel", () => {
      let runtime: StoreRuntime;
      const iso = store.sql("iso", { schema: appSchema });
      const ALL: Effects = {
        reads: ["sql:notes", "sql:plans"],
        writes: ["sql:notes", "sql:plans", "sql:iso:raw"],
      };

      beforeAll(async () => {
        runtime = createStoreRuntime({
          drivers: {
            sql: pgliteDriver,
            kv: memoryDrivers.kv,
            files: memoryDrivers.files,
            index: memoryDrivers.index,
          },
          sqlUrl: "memory://",
          modelConnect: async () => db.connect,
        });
        runtime.register(iso);
        await runtime.startModels();
      }, 30_000);

      afterAll(async () => {
        await runtime?.close();
      });

      const fxFor = (
        tenantId: string | null,
        extra: { surface?: "worker" | "clock"; flowName?: string } = {},
      ) =>
        createFx({
          flow: extra.flowName ?? "flows.notes",
          effects: ALL,
          storeRuntime: runtime,
          tenantEnabled: true,
          flowTenantScoped: true,
          tenant: { id: tenantId },
          ...(extra.surface !== undefined
            ? { surface: extra.surface, job: { handler: "flows.job", grants: [] } }
            : { auth: { userId: "u1", scopes: [] } }),
        } as never);

      test("a flow as tenant A reads and writes A, and not B", async () => {
        const a = fxFor("a").store(iso);
        const b = fxFor("b").store(iso);
        const row = await a.notes.insert({ title: "from a" });
        await b.notes.insert({ title: "from b" });
        expect((await a.notes.find({ limit: 10 })).map((r) => r.title)).toEqual(["from a"]);
        expect((await b.notes.find({ limit: 10 })).map((r) => r.title)).toEqual(["from b"]);
        await b.notes.update({ where: { id: row.id }, set: { title: "taken" } });
        await b.notes.delete({ where: { id: row.id } });
        expect((await a.notes.find({ limit: 10 })).map((r) => r.title)).toEqual(["from a"]);
      });

      test("a handle taken as A is refused once the caller is B", async () => {
        const who = { id: "a" as string | null };
        const fx = createFx({
          flow: "flows.notes",
          effects: ALL,
          storeRuntime: runtime,
          tenantEnabled: true,
          tenant: who,
          auth: { userId: "u1", scopes: [] },
        } as never);
        const old = fx.store(iso);
        await old.notes.insert({ title: "a-1" });
        who.id = "b";
        const refused = await refusal(() => old.notes.find({ limit: 1 }));
        expect((refused as OkeError | undefined)?.code).toBe(OKE_ERRORS.STORE_CLIENT_REFUSED.code);
      });

      for (const surface of ["worker", "clock"] as const) {
        test(`${surface}: no tenant means no tenant table (OKE1840); the global table works`, async () => {
          const client = fxFor(null, { surface }).store(iso);
          await client.plans.insert({ name: "shared" });
          const refused = await refusal(async () => client.notes);
          expect((refused as OkeError | undefined)?.code).toBe(1840);
          expect(await count(db, "admin", "plans")).toBe(1);
        });
      }

      test("a worker with no tenant cannot use unscoped() to get round it without a reason (OKE1851)", async () => {
        const client = fxFor(null, { surface: "worker" }).store(iso) as unknown as {
          unscoped(reason?: unknown): unknown;
        };
        const refused = await refusal(async () => client.unscoped(""));
        expect((refused as OkeError | undefined)?.code).toBe(1851);
      });

      test("a worker with a reason reads across tenants, and cannot write there", async () => {
        await fxFor("a").store(iso).notes.insert({ title: "a-1" });
        await fxFor("b").store(iso).notes.insert({ title: "b-1" });
        const across = fxFor(null, { surface: "worker" }).store(iso).unscoped("rebuild index");
        expect((await across.notes.find({ limit: 10 })).map((r) => r.title).sort()).toEqual([
          "a-1",
          "b-1",
        ]);
        // OKModel: `unscoped()` under row-level security is read-only (OKM1701).
        const refused = await refusal(() => across.notes.insert({ title: "x" }));
        expect(refused).toBeDefined();
      });

      test("unscoped() under a user Principal is refused (OKE1850), and so is a service key", async () => {
        const user = fxFor("a").store(iso);
        const refusedUser = await refusal(async () => user.unscoped("because"));
        expect((refusedUser as OkeError | undefined)?.code).toBe(1850);
        const service = createFx({
          flow: "flows.notes",
          effects: ALL,
          storeRuntime: runtime,
          tenantEnabled: true,
          tenant: { id: "a" },
          auth: { userId: "svc", apiKeyId: "key-1", scopes: [] },
        } as never).store(iso);
        const refusedService = await refusal(async () => service.unscoped("because"));
        expect((refusedService as OkeError | undefined)?.code).toBe(1850);
      });

      test("trusted() raw SQL under a user Principal is refused (OKE1852), and the table is not read", async () => {
        await fxFor("b").store(iso).notes.insert({ title: "b-secret" });
        const client = fxFor("a").store(iso);
        const typedRaw = raw as unknown as (
          client: object,
          text: string,
          params: unknown[],
        ) => Promise<unknown>;
        const refused = await refusal(() =>
          typedRaw(trusted(client, "sneaky"), "select title from notes", []),
        );
        expect((refused as OkeError | undefined)?.code).toBe(1852);
      });

      test("an HTTP flow as tenant A cannot read or write tenant B", async () => {
        resetBindings();
        resetFlowSeq();
        resetStores();
        const flowStore = store.sql("iso", { schema: appSchema });
        const add = flow("notes.add", {
          effects: { reads: ["sql:notes"], writes: ["sql:notes"] },
          do: async (input: { title: string }, fx) => {
            const { notes } = fx.store(flowStore);
            return await notes.insert({ title: input.title });
          },
        });
        const list = flow("notes.list", {
          effects: { reads: ["sql:notes"] },
          do: async (_input: unknown, fx) => {
            const { notes } = fx.store(flowStore);
            return (await notes.find({ limit: 50 })).map((row) => row.title);
          },
        });
        const rename = flow("notes.rename", {
          effects: { reads: ["sql:notes"], writes: ["sql:notes"] },
          do: async (input: { id: string; title: string }, fx) => {
            const { notes } = fx.store(flowStore);
            await notes.update({ where: { id: input.id }, set: { title: input.title } });
            await notes.delete({ where: { id: input.id } });
            return null;
          },
        });
        const peek = flow("notes.peek", {
          effects: { reads: ["sql:notes"] },
          do: async (_input: unknown, fx) => {
            const client = fx.store(flowStore) as unknown as { unscoped(reason: string): unknown };
            client.unscoped("peek at everyone");
            return null;
          },
        });
        on(http.post("/notes"), add);
        on(http.get("/notes"), list);
        on(http.patch("/notes/:id"), rename);
        on(http.get("/peek"), peek);
        const app = oke({
          name: `isolation-${variant.name}`,
          env: "test",
          startScheduler: false,
          stores: [flowStore],
          gate: { unguardedHttp: "allow", auth: { tenant: true } },
        });
        const { bindStore } = await import("./boot-bind/store.ts");
        const bootOptions = {
          env: "test" as const,
          startScheduler: false,
          stores: [flowStore],
          unguardedHttp: "allow" as const,
          config: { drivers: { store: { sql: { test: "memory" as const } } } },
        };
        const storeElement = bindStore(bootOptions as never, "test", () => Date.now(), false, {
          modelConnect: async () => db.connect,
        });
        await app.boot({
          ...bootOptions,
          elements: { store: storeElement },
        } as never);
        try {
          const call = async (name: string, tenantId: string, input?: unknown) => {
            const flowDef = app.flow(name)!;
            const trigger = flowDef.triggers[0] as Trigger;
            const principal = {
              plane: "user" as const,
              userId: `user-of-${tenantId}`,
              scopes: [] as string[],
              verified: true,
              tenantId,
            };
            const result = await app.execute(flowDef, input, trigger, {
              principal,
              auth: principal,
              tenant: { id: tenantId },
            } as never);
            return {
              output: result.output as unknown,
              error: (result.failure?.error ?? result.ctx.error) as
                | { code?: unknown }
                | OkeError
                | undefined,
            };
          };
          const created = await call("notes.add", "a", { title: "a-private" });
          expect(created.error).toBeUndefined();
          await call("notes.add", "b", { title: "b-private" });
          expect((await call("notes.list", "a")).output).toEqual(["a-private"]);
          expect((await call("notes.list", "b")).output).toEqual(["b-private"]);
          // B names A's row by id: no row of B matches, so nothing changes.
          const id = (created.output as { id: string }).id;
          await call("notes.rename", "b", { id, title: "taken" });
          expect((await call("notes.list", "a")).output).toEqual(["a-private"]);
          // The flow runs as a user: the way across tenants is closed.
          const peeked = await call("notes.peek", "a");
          expect((peeked.error as { code?: unknown } | undefined)?.code).toBe(1850);
        } finally {
          await app.stop();
        }
      }, 60_000);
    });
  });
}

// ── What 6g turns on ──────────────────────────────────────────────────────────
//
// The app login can run SQL, so it can set any setting a policy reads. OKModel says so
// itself: "it does not authenticate: a role that can run SQL can set the same names". Until
// the context is signed (6g, waits on OKModel 0.12.3) each of these is a hole, not a test
// that passes. They are `todo`, not `skip` and not green.

describe("adversarial: a raw SET of a session setting spoofs the context (6g)", () => {
  test.todo("SET app.tenant = '<other tenant>' from the app login does not widen what it reads");
  test.todo("SET app.unscoped from the app login does not read every tenant");
  test.todo("SET app.user_id = '<other user>' from the app login does not read their rows");
  test.todo("SET app.scopes = '{<scope>}' from the app login does not unlock scoped rows");
  test.todo(
    "set_config('app.tenant', …, false) (session-wide) is not honoured past the transaction",
  );
});
