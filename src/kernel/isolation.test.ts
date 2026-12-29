/**
 * Tenant isolation on the OKModel path, proven on a database that enforces it,
 * with the signed session context of `okeSession`.
 *
 * One file, two drivers: every check runs on PGlite (in-process) and, with
 * `OKE_TEST_POSTGRES_URL` (an admin login), on real PostgreSQL (the CI
 * `postgres · <major>` job runs every suite that reads it, this one included):
 *
 * - **postgres**: the five logins `okm roles apply` creates, the schema pushed by the
 *   migration role, the app as `oke_app` (DML only, no `BYPASSRLS`, nothing on the
 *   key table).
 * - **pglite**: one in-process connection, so the roles are entered with `SET ROLE`
 *   on it. It runs the same code and proves no isolation: the connection that
 *   opened it can read the keys, so the checks that need a separate login run on
 *   postgres only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { raw, registerRawLock, trusted } from "okmodel/pg";
import { connect as connectBun } from "okmodel/pg/bun";
import { connect as connectPglite, open as openPglite } from "okmodel/pg/pglite";
import { testing } from "okmodel/testing";

import { memoryDrivers } from "../drivers/memory.ts";
import { urlAs } from "../drivers/pg-roles.ts";
import { pgliteDriver } from "../drivers/pglite.ts";
import { assertAppLogin } from "../elements/store/app-role.ts";
import { queryStore } from "../console/server/store.ts";
import { clock, resetClocks } from "../elements/clock/declare.ts";
import { resetSignals, signal } from "../elements/signal/declare.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import type { ModelConnect } from "../elements/store/okmodel.ts";
import { createStoreRuntime, type StoreRuntime } from "../elements/store/runtime.ts";
import { OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { oke } from "./app.ts";
import { OKE_ERRORS, type OkeError } from "./errors.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { createFx } from "./fx.ts";
import { isolationSchema } from "./isolation.fixture.ts";
import { roleNames, signedPostgres } from "./signed-db.fixture.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";
import type { Effects, Manifest } from "../manifest/types.ts";
import type { Trigger } from "./triggers.ts";

const KEY = "isolation-suite-context-key-0123456789abcdef";
const { schema: appSchema, session } = isolationSchema([KEY]);

// ── One database per driver ───────────────────────────────────────────────────

type Role = "app" | "console" | "viewer";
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

/**
 * PGlite's roles, shaped like the real ones: DML under RLS for the app, SELECT under
 * RLS for the viewer, and a Console role that holds nothing until it sets the app role.
 * None reaches the keys.
 */
function roleStatements(names: Readonly<Record<Role, string>>): readonly string[] {
  return [
    `GRANT USAGE ON SCHEMA public TO "${names.app}", "${names.console}", "${names.viewer}"`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${names.app}"`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${names.app}"`,
    `GRANT SELECT ON ALL TABLES IN SCHEMA public TO "${names.viewer}"`,
    `REVOKE ALL ON okm_session_keys FROM "${names.app}", "${names.viewer}"`,
    `GRANT "${names.app}" TO "${names.console}" WITH INHERIT FALSE`,
  ];
}

const rowsOf = (rows: readonly unknown[]): Cell[][] =>
  rows.map((row) => (Array.isArray(row) ? (row as Cell[]) : Object.values(row as object)));

async function openPgliteDb(): Promise<Db> {
  const pool = await openPglite();
  // The schema and its signing keys, as `testing()` applies them. The client it makes for
  // itself is not used: the suite connects its own, under roles of its own names.
  const harness = await testing(pool, { schema: appSchema });
  const names = roleNames();
  const roles = { app: names.app, console: names.console, viewer: names.viewer } as const;
  await pool.execute(`CREATE ROLE "${names.app}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await pool.execute(`CREATE ROLE "${names.console}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await pool.execute(`CREATE ROLE "${names.viewer}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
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
      // The harness drops what it applied as the login, then closes the pool.
      await pool.execute("RESET ROLE").catch(() => undefined);
      await harness.close().catch(() => undefined);
    },
  };
}

const SCHEMA_SOURCE = `import { isolationSchema } from ${JSON.stringify(new URL("./isolation.fixture.ts", import.meta.url).pathname)};
export const appSchema = isolationSchema([${JSON.stringify(KEY)}]).schema;
`;

async function openPostgresDb(): Promise<Db> {
  const database = await signedPostgres(OKE_TEST_POSTGRES_URL!, SCHEMA_SOURCE);
  const { app, console, viewer } = database.names;
  const roles = { app, console, viewer } as const;
  const urls: Record<Role, string> = database.urls;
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
      withSql(who === "admin" ? database.adminUrl : urls[who], async (sql) =>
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
    close: () => database.drop(),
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
  with(values: { principal?: string; kind?: string; scopes?: string[] }): Scoped;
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

/** A context the app signs for tenant `id`, as a client of the schema does. */
const signedContext = (id: string): string =>
  (session.signer!() as { sign(tenant: object, settings: readonly unknown[]): string }).sign(
    { value: id },
    [["kind", "user"]],
  );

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
      client.for({ tenantId }).with({ principal: userId, kind: "user", scopes });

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
        expect(seen).toEqual([]);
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
          `SELECT coalesce(current_setting('okm.ctx', true), ''), coalesce(current_setting('app.tenant', true), ''), coalesce(current_setting('app.unscoped', true), '')`,
        );
      const clean = [["", "", ""]];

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

      test("the bare oke_console login reads and writes no app table", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        for (const statement of [
          `SELECT count(*) FROM notes`,
          `SELECT count(*) FROM docs`,
          `SELECT count(*) FROM plans`,
          `INSERT INTO notes ("tenantId", title) VALUES ('a', 'x')`,
          `UPDATE notes SET title = 'x'`,
          `DELETE FROM notes`,
        ]) {
          const refused = await refusal(() => db.run("console", statement));
          expect(refused?.message, statement).toMatch(/permission denied/);
        }
      });

      test("after SET LOCAL ROLE oke_app, oke_console reads and writes one tenant", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("b").notes.insert({ title: "b-1" });
        const seen = await db.inTx("console", async (run) => {
          await run(`SET LOCAL ROLE "${db.roles.app}"`);
          // The app role with no signed context is still under row-level security.
          const unsigned = await run(`SELECT title FROM notes`);
          await run(`SELECT set_config('okm.ctx', '${signedContext("a")}', true)`);
          await run(`INSERT INTO notes ("tenantId", title) VALUES ('a', 'a-2')`);
          await run(`UPDATE notes SET title = title || '!'`);
          const own = await run(`SELECT title FROM notes ORDER BY id`);
          const other = await refusal(() =>
            run(`INSERT INTO notes ("tenantId", title) VALUES ('b', 'x')`),
          );
          return { unsigned, own, other: other?.message };
        });
        expect(seen.unsigned).toEqual([]);
        expect(seen.own).toEqual([["a-1!"], ["a-2!"]]);
        expect(seen.other).toMatch(/row-level security/);
      });

      test("oke_viewer reads only under row-level security, and cannot write", async () => {
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("b").notes.insert({ title: "b-1" });
        expect(await count(db, "viewer", "notes")).toBe(0);
        const signed = await db.inTx("viewer", async (run) => {
          await run(`SELECT set_config('okm.ctx', '${signedContext("a")}', true)`);
          return run(`SELECT title FROM notes ORDER BY id`);
        });
        expect(signed).toEqual([["a-1"]]);
        for (const statement of [
          `INSERT INTO notes ("tenantId", title) VALUES ('a', 'x')`,
          `UPDATE notes SET title = 'x'`,
          `DELETE FROM notes`,
          `TRUNCATE notes`,
        ]) {
          const refused = await refusal(() => db.run("viewer", statement));
          expect(refused?.message, statement).toMatch(/permission denied/);
        }
      });

      // PGlite checks SET ROLE against the superuser that opened the connection.
      test.skipIf(variant.name !== "postgres")("oke_viewer cannot SET ROLE", async () => {
        for (const role of [db.roles.app, db.roles.console, "postgres"]) {
          const refused = await refusal(() => db.run("viewer", `SET ROLE "${role}"`));
          expect(refused?.message, role).toMatch(/permission denied/);
        }
      });

      test.skipIf(variant.name !== "postgres")(
        "the OKModel client refuses a login with BYPASSRLS (OKM1707)",
        async () => {
          const role = `oke_bypass_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
          const password = "oke-bypass-test-password";
          // A member of the app role, so only BYPASSRLS stands between it and a read.
          await db.run(
            "admin",
            `CREATE ROLE "${role}" LOGIN BYPASSRLS PASSWORD '${password}' IN ROLE "${db.roles.app}"`,
          );
          try {
            const bypassing = (await connectBun(urlAs(db.appUrl!, role, password), {
              schema: appSchema,
              session,
            } as never)) as unknown as Client;
            try {
              await bypassing.connected;
              const refused = await refusal(() =>
                bypassing.for({ tenantId: "a" }).notes.find({ limit: 1 }),
              );
              expect(refused?.code).toBe("OKM1707");
            } finally {
              await bypassing.close();
            }
          } finally {
            await db.run("admin", `DROP ROLE "${role}"`);
          }
        },
      );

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

    // ── The app login runs SQL of its own ────────────────────────────────────

    describe("adversarial: the app login cannot write its own context", () => {
      const seed = async () => {
        await as("a", "u1", ["billing"]).docs.insert({
          title: "a-doc",
          ownerId: "u1",
          scope: "billing",
        });
        await tenant("a").notes.insert({ title: "a-1" });
        await tenant("b").notes.insert({ title: "b-1" });
      };
      /** What a session of the app login reads after running `setup` in its transaction. */
      const after = (setup: string, select: string) =>
        db.inTx("app", async (run) => {
          await run(setup);
          return run(select);
        });
      const NOTES = `SELECT title FROM notes ORDER BY id`;
      const DOCS = `SELECT title FROM docs ORDER BY id`;

      test("SET app.tenant = '<other tenant>' does not widen what it reads", async () => {
        await seed();
        expect(await after(`SET LOCAL app.tenant = 'b'`, NOTES)).toEqual([]);
      });

      test("SET app.unscoped does not read every tenant", async () => {
        await seed();
        expect(await after(`SET LOCAL app.unscoped = 'on'`, NOTES)).toEqual([]);
      });

      test("SET app.user_id = '<user>' does not read their rows", async () => {
        await seed();
        expect(await after(`SET LOCAL app.user_id = 'u1'`, DOCS)).toEqual([]);
      });

      test("SET app.scopes = '{<scope>}' does not unlock scoped rows", async () => {
        await seed();
        expect(await after(`SET LOCAL app.scopes = '{billing}'`, DOCS)).toEqual([]);
      });

      test("set_config('app.tenant', …, false) (session-wide) is not honoured", async () => {
        await seed();
        expect(await after(`SELECT set_config('app.tenant', 'a', false)`, NOTES)).toEqual([]);
      });

      test("a forged or edited okm.ctx is refused, not read", async () => {
        await seed();
        const forged = `{"ts":${Date.now()},"tenant":"b"}`;
        for (const context of [forged, `deadbeefdeadbeef.${"0".repeat(64)}.${forged}`]) {
          const refused = await refusal(() =>
            after(`SELECT set_config('okm.ctx', '${context}', true)`, NOTES),
          );
          expect(refused?.message, context).toMatch(/session context was refused/);
        }
        // A real context with one character of its body changed.
        const real = signedContext("a");
        const refused = await refusal(() =>
          after(
            `SELECT set_config('okm.ctx', '${real.replace('"tenant":"a"', '"tenant":"b"')}', true)`,
            NOTES,
          ),
        );
        expect(refused?.message).toMatch(/session context was refused/);
        // Unchanged, it is the caller's own context: still tenant a, nothing more.
        expect(await after(`SELECT set_config('okm.ctx', '${real}', true)`, NOTES)).toEqual([
          ["a-1"],
        ]);
      });

      test("the app login cannot read or write the signing keys", async () => {
        for (const statement of [
          `SELECT * FROM okm_session_keys`,
          `INSERT INTO okm_session_keys (kid, ikey, okey) VALUES ('x', '\\x00', '\\x00')`,
          `UPDATE okm_session_keys SET kid = 'x'`,
          `DELETE FROM okm_session_keys`,
          `TRUNCATE okm_session_keys`,
        ]) {
          const refused = await refusal(() => db.run("app", statement));
          expect(refused?.message, statement).toMatch(/permission denied/);
        }
      });

      test("two principals interleaved on one connection each see their own rows", async () => {
        await as("a", "u1").docs.insert({ title: "u1-doc", ownerId: "u1" });
        await as("a", "u2").docs.insert({ title: "u2-doc", ownerId: "u2" });
        const reads = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            as("a", i % 2 === 0 ? "u1" : "u2").docs.find({ limit: 10 }),
          ),
        );
        reads.forEach((rows, i) => {
          expect(rows.map((r) => r["title"])).toEqual([i % 2 === 0 ? "u1-doc" : "u2-doc"]);
        });
      });

      test("the context is gone after commit and after rollback", async () => {
        const read = `SELECT coalesce(current_setting('okm.ctx', true), '')`;
        await tenant("a").notes.insert({ title: "a-1" });
        expect(await db.run("app", read)).toEqual([[""]]);
        await refusal(() =>
          tenant("a").tx(async (tx) => {
            await tx.notes.insert({ title: "a-2" });
            throw new Error("boom");
          }),
        );
        expect(await db.run("app", read)).toEqual([[""]]);
      });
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
          // The Console's store handle opens PGlite beside the model client; keep it in memory.
          sql: { iso: { name: "iso", primary: { url: "memory://isolation-console" } } },
          modelConnect: async () => db.connect,
        });
        runtime.register(iso);
        await runtime.startModels();
      }, 30_000);

      afterAll(async () => {
        await runtime?.close();
      });

      /** Boot options whose store element connects as this variant's app login. */
      async function storeBoot(flowStore: ReturnType<typeof store.sql>) {
        const { bindStore } = await import("./boot-bind/store.ts");
        const options = {
          env: "test" as const,
          startScheduler: false,
          stores: [flowStore],
          unguardedHttp: "allow" as const,
          config: { drivers: { store: { sql: { test: "memory" as const } } } },
        };
        const element = bindStore(options as never, "test", () => Date.now(), false, {
          modelConnect: async () => db.connect,
        });
        return { ...options, elements: { store: element } };
      }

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

      test("trusted() raw SQL under a user Principal is refused by the signed hatch (OKM1703)", async () => {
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
        // OKModel's hatch check runs at `trusted()`, before OKE's statement guard (OKE1852).
        expect(refused).toMatchObject({ code: "OKM1703" });
      });

      test("an operator flow's trusted() raw SQL stays inside its tenant", async () => {
        await fxFor("a").store(iso).notes.insert({ title: "a-1" });
        await fxFor("b").store(iso).notes.insert({ title: "b-secret" });
        const client = createFx({
          flow: "flows.notes",
          effects: ALL,
          storeRuntime: runtime,
          tenantEnabled: true,
          tenant: { id: "a" },
          operator: { id: "op1" },
        } as never).store(iso);
        // Typed raw() sends the statement as written, with no tenant predicate. It runs only
        // from a lock, so register the two statements here in place of `okm raw sync`.
        const SELECT = "select title from notes";
        const INSERT = `insert into notes ("tenantId", title) values ($1, $2)`;
        const text = { pgType: "text" };
        const key = (statement: string) =>
          new Bun.CryptoHasher("sha256").update(`postgres\n${statement}`).digest("hex");
        registerRawLock({
          version: 1,
          dialect: "postgres",
          catalogHash: "test",
          statements: {
            [key(SELECT)]: {
              sql: SELECT,
              kind: "read",
              params: [],
              columns: [{ name: "title", pgType: "text", nullable: false }],
            },
            [key(INSERT)]: { sql: INSERT, kind: "write", params: [text, text], columns: [] },
          },
        });
        try {
          const typedRaw = raw as unknown as (
            client: object,
            text: string,
            params: unknown[],
          ) => Promise<unknown>;
          const operator = trusted(client, "support lookup");
          expect(await typedRaw(operator, SELECT, [])).toEqual([{ title: "a-1" }]);
          const refused = await refusal(() => typedRaw(operator, INSERT, ["b", "planted"]));
          expect(refused).toMatchObject({ kind: "forbidden", fieldReason: "policy" });
          expect(await count(db, "admin", "notes")).toBe(2);
        } finally {
          registerRawLock(undefined);
        }
      });

      test("policies read principal and scopes from a signal, a Clock job and the Console's view-as", async () => {
        resetBindings();
        resetFlowSeq();
        resetStores();
        resetSignals();
        resetClocks();
        await db.run(
          "admin",
          `INSERT INTO docs ("tenantId", title, "ownerId", scope) VALUES
            ('a', 'signal-doc', 'system:docs.signal', 'billing:read'),
            ('a', 'clock-doc', 'system:docs.clock', NULL),
            ('b', 'clock-doc-b', 'system:docs.clock', NULL),
            ('a', 'user-doc', 'u1', 'billing:read')`,
        );
        const flowStore = store.sql("iso", { schema: appSchema });
        const seen: Record<string, unknown[]> = {};
        const made = signal.once("docs.made", { grants: ["billing:read"] });
        const onSignal = flow("docs.signal", {
          effects: { reads: ["sql:docs"] },
          do: async (_input: unknown, fx) => {
            const { docs } = fx.store(flowStore);
            seen["signal"] = (await docs.find({ limit: 10 })).map((row) => row.title);
          },
        });
        // A schedule has no tenant: `unscoped()` is allowed for the system principal, and the
        // owner policy still holds.
        const nightly = clock.every("nightly", "1h");
        const onClock = flow("docs.clock", {
          effects: { reads: ["sql:docs"] },
          do: async (_input: unknown, fx) => {
            const all = fx.store(flowStore).unscoped("nightly report");
            seen["clock"] = (await all.docs.find({ limit: 10, orderBy: { id: "asc" } })).map(
              (row) => row.title,
            );
          },
        });
        on(made, onSignal);
        on(nightly, onClock);
        const app = oke({
          name: `isolation-jobs-${variant.name}`,
          env: "test",
          startScheduler: false,
          stores: [flowStore],
          signals: [made],
          clocks: [nightly],
          gate: { unguardedHttp: "allow", auth: { tenant: true } },
        });
        const boot = await storeBoot(flowStore);
        await app.boot({ ...boot, signals: [made], clocks: [nightly] } as never);
        try {
          await app.dispatchSignal(
            "docs.made",
            {},
            {
              origin: { principal: "u1", tenant: "a", request: "req-1" },
            },
          );
          await app.dispatchEvery("nightly");
          expect(seen).toEqual({ signal: ["signal-doc"], clock: ["clock-doc", "clock-doc-b"] });

          const viewAs = async (userId: string, scopes: string[]) => {
            const result = await queryStore(
              runtime,
              {
                oke: "1.0",
                app: "isolation",
                tenancy: { enabled: true },
                stores: { iso: { facet: "sql" } },
              } as unknown as Manifest,
              {
                ref: "sql:iso",
                child: "docs",
                rls: { gate: "member", userId, scopes, tenantId: "a" },
              },
            );
            return (result.rows ?? []).map((row) => row.title);
          };
          expect(await viewAs("u1", ["billing:read"])).toEqual(["user-doc"]);
          expect(await viewAs("u1", [])).toEqual([]);
          expect(await viewAs("u2", ["billing:read"])).toEqual([]);
        } finally {
          await app.stop();
        }
      }, 60_000);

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
        await app.boot((await storeBoot(flowStore)) as never);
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
