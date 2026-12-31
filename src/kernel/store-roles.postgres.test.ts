/**
 * The five database roles on a real PostgreSQL (`OKE_TEST_POSTGRES_URL`, an admin login;
 * skipped without one).
 *
 * Roles are cluster-wide and other suites use `oke_app`, so this suite declares the same
 * five roles under a unique suffix and runs everything the real names would: `okm roles
 * apply` (through `provisionDevRoles`), `okm push` as the migration role, then each login.
 * What the names themselves are is pinned in `pg-roles.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { connect } from "okmodel/pg/bun";

import { openConsolePersistence } from "../console/server/operator-db.ts";
import { provisionDevRoles, provisionDevRolesIntoStack } from "../cli/okmodel/roles.ts";
import { runOkm } from "../cli/okmodel/okm.ts";
import { createOperator } from "../auth/operator.ts";
import { issueSession, revokeFamily, rotateRefresh } from "../auth/sessions.ts";
import { createPostgresJournalStore } from "../drivers/journal-postgres.ts";
import { assertAppLogin } from "../elements/store/app-role.ts";
import { builtinVaultDriver, openBuiltinVaultAdapter } from "../drivers/vault-builtin.ts";
import {
  devRoleUrls,
  OKE_DB_URL_ENV,
  probeLoginReach,
  probeLoginRole,
} from "../drivers/pg-roles.ts";
import {
  okeAuthTables,
  okeConsoleTables,
  okeOauthTables,
  okeTables,
  okeVaultTables,
} from "../tables/index.ts";
import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";

const available = OKE_TEST_POSTGRES_URL !== undefined;
const db = await isolatedPostgres();
const adminUrl = db?.url ?? "";

const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
const names = {
  migrate: `oke_migrate_${suffix}`,
  app: `oke_app_${suffix}`,
  console: `oke_console_${suffix}`,
  vault: `oke_vault_${suffix}`,
  viewer: `oke_viewer_${suffix}`,
} as const;
const urls = available ? devRoleUrls(adminUrl, names) : undefined;
const MIGRATE = urls?.[OKE_DB_URL_ENV.migrate] ?? "";
const APP = urls?.[OKE_DB_URL_ENV.app] ?? "";
const CONSOLE = urls?.[OKE_DB_URL_ENV.console] ?? "";
const VAULT = urls?.[OKE_DB_URL_ENV.vault] ?? "";
const VIEWER = urls?.[OKE_DB_URL_ENV.viewer] ?? "";

const repoNodeModules = new URL("../../node_modules", import.meta.url).pathname;
let root = "";
const engineDb = await isolatedPostgres();
const engineUrls: Record<string, string> = engineDb ? devRoleUrls(engineDb.url, names) : {};
const extraRoots: string[] = [];

const TABLES_ENTRY = new URL("../tables/index.ts", import.meta.url).pathname;
/** An app schema that carries every engine table group, like the starters do. */
const SCHEMA = `import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
const notes = table("notes", { id: t.identity(), title: t.text() });
export const appSchema = schema({ tables: [notes], tenancy: rlsTenancy({ key: "tenantId", type: "text" }) });
`;

/** The engine tables, the way a starter's schema spreads them in next to its own. */
const ENGINE_SCHEMA = `import { schema, table, t } from "okmodel/pg";
import { global, rlsTenancy } from "okmodel/tenancy";
import { okeTables, okeAuthTables, okeOauthTables, okeVaultTables } from "${TABLES_ENTRY}";
// A table the runtime never touches: \`app: []\` grants it nothing.
const sealedLog = table(
  "sealed_log",
  { id: t.text().primaryKey(), line: t.text() },
  { tenancy: global("grant test"), grants: { app: [] } },
);
export const engineSchema = schema({
  tables: [...okeTables, ...okeAuthTables, ...okeOauthTables, ...okeVaultTables, sealedLog],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
});
`;

/** The Console operator tables: their own catalog, in the `oke_console` namespace. */
const CONSOLE_SCHEMA = `import { schema } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { okeConsoleTables } from "${TABLES_ENTRY}";
export const consoleSchema = schema({ tables: [...okeConsoleTables], tenancy: rlsTenancy({ key: "tenantId", type: "text" }) });
`;

/** The config the starter ships, with this suite's role names. */
const config = (namespace?: string) => `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./db/schema.ts",${namespace ? `\n  namespace: "${namespace}",\n  grants: { console: "read" },` : ""}
  migrations: "./db/migrations",
  database: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL!,
  roles: {
    migration: { name: "${names.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${names.app}", env: "DATABASE_URL" },
    reporting: { name: "${names.viewer}", env: "VIEWER_DATABASE_URL" },
    console: { name: "${names.console}", env: "CONSOLE_DATABASE_URL", memberOf: [{ role: "app", inherit: false }] },
    vault: { name: "${names.vault}", env: "VAULT_DATABASE_URL" },
  },
});
`;

const ENGINE_APP = () => engineUrls[OKE_DB_URL_ENV.app]!;
const ENGINE_MIGRATE = () => engineUrls[OKE_DB_URL_ENV.migrate]!;
const CONSOLE_ENGINE = () => engineUrls[OKE_DB_URL_ENV.console]!;
const VAULT_ENGINE = () => engineUrls[OKE_DB_URL_ENV.vault]!;
const VIEWER_ENGINE = () => engineUrls[OKE_DB_URL_ENV.viewer]!;

async function as<T>(url: string, fn: (sql: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

/** The error a statement raises, or `undefined`. */
async function failure(url: string, statement: string): Promise<string | undefined> {
  return as(url, async (sql) => {
    try {
      await sql.unsafe(statement);
      return undefined;
    } catch (error) {
      return (error as Error).message;
    }
  });
}

describe.skipIf(!available)("four database roles — real PostgreSQL", () => {
  let provisioned: Awaited<ReturnType<typeof provisionDevRoles>>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oke-roles-"));
    await mkdir(join(root, "db"), { recursive: true });
    await symlink(repoNodeModules, join(root, "node_modules"));
    await Bun.write(join(root, "okmodel.config.ts"), config());
    await Bun.write(join(root, "db/schema.ts"), SCHEMA);
    provisioned = await provisionDevRoles({ cwd: root, adminUrl, roles: names });
    const push = await runOkm(root, ["push"], { overlay: urls! });
    if (push.envelope?.ok !== true) throw new Error(`okm push failed: ${JSON.stringify(push)}`);
    // The engine tables go to a database of their own with the same three roles: the
    // migration role pushes them (and the Console operator tables, a second catalog in the
    // `oke_console` namespace), the app login only ever reads and writes them.
    const engineProvision = await provisionDevRoles({
      cwd: root,
      adminUrl: engineDb!.url,
      roles: names,
    });
    if (!engineProvision.ok) throw new Error("engine database roles failed");
    for (const [dir, file, content, namespace] of [
      ["oke-roles-engine-", "engineSchema", ENGINE_SCHEMA, undefined],
      ["oke-roles-console-", "consoleSchema", CONSOLE_SCHEMA, "oke_console"],
    ] as const) {
      const where = await mkdtemp(join(tmpdir(), dir));
      extraRoots.push(where);
      await mkdir(join(where, "db"), { recursive: true });
      await symlink(repoNodeModules, join(where, "node_modules"));
      await Bun.write(join(where, "okmodel.config.ts"), config(namespace));
      await Bun.write(join(where, "db/schema.ts"), content);
      const pushed = await runOkm(where, ["push"], { overlay: engineUrls });
      if (pushed.envelope?.ok !== true) {
        throw new Error(`okm push (${file}) failed: ${JSON.stringify(pushed)}`);
      }
    }
    // Two tenants' rows, written by the admin login (it bypasses RLS).
    await as(adminUrl, async (sql) => {
      await sql.unsafe(`INSERT INTO notes ("tenantId", title) VALUES ('t1', 'one'), ('t2', 'two')`);
    });
  });

  afterAll(async () => {
    await db?.drop();
    await as(OKE_TEST_POSTGRES_URL!, async (sql) => {
      for (const role of Object.values(names)) {
        await sql.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      }
    });
    if (root !== "") await rm(root, { recursive: true, force: true });
    for (const dir of extraRoots) await rm(dir, { recursive: true, force: true });
  });

  test("oke dev provisioning creates the five roles with the declared attributes", async () => {
    expect(provisioned.ok).toBe(true);
    const rows = await as(adminUrl, (sql) =>
      sql.unsafe(
        `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname LIKE '%\\_${suffix}' ORDER BY rolname`,
      ),
    );
    const byName = new Map(
      (
        rows as {
          rolname: string;
          rolsuper: boolean;
          rolbypassrls: boolean;
          rolcanlogin: boolean;
        }[]
      ).map((r) => [r.rolname, r]),
    );
    for (const name of Object.values(names)) {
      expect(byName.get(name)?.rolcanlogin).toBe(true);
      expect(byName.get(name)?.rolsuper).toBe(false);
    }
    expect(byName.get(names.console)?.rolbypassrls).toBe(false);
    expect(byName.get(names.viewer)?.rolbypassrls).toBe(false);
    expect(byName.get(names.app)?.rolbypassrls).toBe(false);
    expect(byName.get(names.vault)?.rolbypassrls).toBe(false);
    expect(byName.get(names.migrate)?.rolbypassrls).toBe(false);
  });

  test("provisioning is idempotent: a second run changes nothing and still works", async () => {
    const again = await provisionDevRoles({ cwd: root, adminUrl, roles: names });
    expect(again.ok).toBe(true);
    if (again.ok) {
      expect(again.text).toContain(`exists ${names.app}`);
      expect(again.text).not.toContain("created");
    }
    // The same passwords still log in.
    expect((await probeLoginRole(APP)).name).toBe(names.app);
  });

  test("the dev stack is pointed at the five role URLs and `.env.local` is merged, admin kept", async () => {
    await Bun.write(
      join(root, ".env.local"),
      `OKE_STORE_SQL_URL=${adminUrl}\nDATABASE_URL=${adminUrl}\nKEEP=1\n`,
    );
    const stackEnv: Record<string, string> = {
      OKE_STORE_SQL_URL: adminUrl,
      DATABASE_URL: adminUrl,
    };
    const result = await provisionDevRolesIntoStack({ cwd: root, stackEnv, roles: names });
    expect(result.ok).toBe(true);
    expect(stackEnv).toMatchObject({ OKE_STORE_SQL_URL: adminUrl, ...urls });
    const file = await Bun.file(join(root, ".env.local")).text();
    expect(file).toContain(`DATABASE_URL=${APP}`);
    expect(file).toContain(`MIGRATE_DATABASE_URL=${MIGRATE}`);
    expect(file).toContain(`CONSOLE_DATABASE_URL=${CONSOLE}`);
    expect(file).toContain(`VAULT_DATABASE_URL=${VAULT}`);
    expect(file).toContain(`VIEWER_DATABASE_URL=${VIEWER}`);
    expect(file).toContain(`OKE_STORE_SQL_URL=${adminUrl}`);
    expect(file).toContain("KEEP=1");
  });

  test("the schema belongs to the migration role", async () => {
    const owner = await as(adminUrl, (sql) =>
      sql.unsafe(`SELECT tableowner FROM pg_tables WHERE tablename = 'notes'`),
    );
    expect((owner as { tableowner: string }[])[0]?.tableowner).toBe(names.migrate);
    expect((await probeLoginRole(MIGRATE)).ownsTables).toBe(true);
  });

  test("oke_app is under RLS and cannot run DDL", async () => {
    expect(await failure(APP, "CREATE TABLE intruder (id int)")).toMatch(/permission denied/);
    expect(await failure(APP, "ALTER TABLE notes ADD COLUMN x int")).toMatch(/must be owner/);
    expect(await failure(APP, "DROP TABLE notes")).toMatch(/must be owner/);
    // No tenant set: row-level security hides every row from the app.
    const seen = await as(APP, (sql) => sql.unsafe(`SELECT count(*)::int AS n FROM notes`));
    expect((seen as { n: number }[])[0]?.n).toBe(0);
    // With the tenant set it sees that tenant's rows only.
    const scoped = await as(APP, (sql) =>
      sql.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('app.tenant', 't1', true)`);
        return tx.unsafe(`SELECT title FROM notes`);
      }),
    );
    expect((scoped as { title: string }[]).map((r) => r.title)).toEqual(["one"]);
    const login = await probeLoginRole(APP);
    expect(login).toMatchObject({ superuser: false, bypassRls: false, ownsTables: false });
  });

  test("the bare oke_console login reads and writes no app table, and sets oke_app", async () => {
    for (const statement of [
      `SELECT count(*) FROM notes`,
      `INSERT INTO notes ("tenantId", title) VALUES ('t1', 'x')`,
      `UPDATE notes SET title = 'x'`,
      `DELETE FROM notes`,
      "CREATE TABLE intruder (id int)",
    ]) {
      expect(await failure(CONSOLE, statement)).toMatch(/permission denied/);
    }
    const login = await probeLoginRole(CONSOLE);
    expect(login).toMatchObject({ superuser: false, bypassRls: false, ownsTables: false });
    expect(await probeLoginReach(CONSOLE)).toMatchObject({
      memberOf: [names.app],
      inherits: [],
    });
    // Inside a transaction it is the app role, under row-level security.
    const inside = await as(CONSOLE, (sql) =>
      sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL ROLE "${names.app}"`);
        return tx.unsafe(`SELECT count(*)::int AS n, current_user AS u FROM notes`);
      }),
    );
    expect((inside as { n: number; u: string }[])[0]).toEqual({ n: 0, u: names.app });
  });

  test("the viewer login only reads, and is a member of no role", async () => {
    for (const statement of [
      `INSERT INTO notes ("tenantId", title) VALUES ('t1', 'x')`,
      `UPDATE notes SET title = 'x'`,
      `DELETE FROM notes`,
      "CREATE TABLE intruder (id int)",
    ]) {
      expect(await failure(VIEWER, statement)).toMatch(/permission denied/);
    }
    for (const role of [names.app, names.console, names.migrate, names.vault]) {
      expect(await failure(VIEWER, `SET ROLE "${role}"`)).toMatch(/permission denied/);
    }
    expect(await probeLoginReach(VIEWER)).toEqual({ memberOf: [], inherits: [], canWrite: false });
    expect(await failure(VIEWER, "SELECT * FROM okm_session_keys")).toMatch(
      /permission denied|does not exist/,
    );
  });

  test("the viewer reads engine tables without their hidden and sensitive columns", async () => {
    expect(
      await failure(VIEWER_ENGINE(), "SELECT id, plane, name FROM oke.oke_api_keys"),
    ).toBeUndefined();
    for (const statement of [
      "SELECT hash FROM oke.oke_api_keys",
      "SELECT email FROM oke.oke_identities",
      "SELECT password_hash FROM oke.oke_credentials",
      "SELECT response_body FROM oke.oke_idempotency",
      "SELECT count(*) FROM oke_console.oke_operators",
      "SELECT count(*) FROM sealed_log",
      ...okeVaultTables.map((tbl) => `SELECT count(*) FROM "oke"."${tbl.name}"`),
    ]) {
      expect([statement, await failure(VIEWER_ENGINE(), statement)]).toEqual([
        statement,
        expect.stringMatching(/permission denied/),
      ]);
    }
    for (const tbl of okeTables) {
      const column = (tbl.options as { grants: { reporting: unknown } }).grants.reporting;
      const columns = column === "read" ? "*" : (column as { select: string[] }).select.join(", ");
      expect([
        tbl.name,
        await failure(VIEWER_ENGINE(), `SELECT ${columns} FROM oke."${tbl.name}"`),
      ]).toEqual([tbl.name, undefined]);
    }
  });

  test("OKM1707 refuses the OKModel client on the owner of the tables", async () => {
    const { appSchema } = (await import(join(root, "db/schema.ts"))) as {
      appSchema: Parameters<typeof connect>[1]["schema"];
    };
    const open = async (url: string) => {
      const client = connect(url, { schema: appSchema });
      try {
        await client.connected;
        return await (
          client as never as { for(i: object): { notes: { find(o: object): Promise<unknown> } } }
        )
          .for({ tenantId: "t1" })
          .notes.find({ limit: 1 });
      } finally {
        await client.close();
      }
    };
    await expect(open(MIGRATE)).rejects.toMatchObject({ code: "OKM1707" });
    // The app login is the one OKModel accepts.
    expect(await open(APP)).toHaveLength(1);
  });

  test("the runtime refuses a superuser or owner DATABASE_URL, and accepts the app login", async () => {
    const refusal = async (url: string) => {
      try {
        await assertAppLogin(url);
        return undefined;
      } catch (error) {
        return error as Error & { code?: number; fix?: string };
      }
    };
    const superuser = await refusal(adminUrl);
    expect(superuser?.name).toBe("OkeError");
    expect(superuser?.code).toBe(1114);
    expect(superuser?.message).toContain("DATABASE_URL");
    expect(superuser?.message).toContain("a superuser");
    const owner = await refusal(MIGRATE);
    expect(owner?.code).toBe(1114);
    expect(owner?.message).toContain("the owner of the tables");
    expect(await refusal(APP)).toBeUndefined();
  });

  test("the runtime boots as oke_app: every engine store opens, and no DDL runs", async () => {
    // The tables came from `okm push` (the migration role). The app login owns nothing and
    // holds no CREATE, so a single DDL statement from any store would raise "permission denied".
    expect(await failure(ENGINE_APP(), "CREATE TABLE public.intruder (id int)")).toMatch(
      /permission denied/,
    );
    const journal = await createPostgresJournalStore({ url: ENGINE_APP() });
    await journal.close();
    const cwd = await mkdtemp(join(tmpdir(), "oke-console-"));
    try {
      // The Console store opens as `oke_console`, never as the app login.
      const persistence = await openConsolePersistence(cwd, {
        env: {
          DATABASE_URL: ENGINE_APP(),
          CONSOLE_DATABASE_URL: CONSOLE_ENGINE(),
          VIEWER_DATABASE_URL: VIEWER_ENGINE(),
        },
        envSecret: "test-secret",
      });
      try {
        // Sign-in, activity and revoke, under the narrowed grants on the session tables.
        const issued = await issueSession(
          persistence.sessions,
          { secret: persistence.secret },
          { id: "op-grants", plane: "operator", scopes: [] },
        );
        await rotateRefresh(
          persistence.sessions,
          { secret: persistence.secret },
          issued.refreshToken,
        );
        await revokeFamily(persistence.sessions, issued.session.familyId);
        const owner = await as(engineDb!.url, (sql) =>
          sql.unsafe(
            `SELECT tableowner FROM pg_tables WHERE schemaname = 'oke_console' AND tablename = 'oke_operators'`,
          ),
        );
        expect((owner as { tableowner: string }[])[0]?.tableowner).toBe(names.migrate);
        expect(await failure(ENGINE_APP(), `CREATE TABLE oke_console.intruder (id int)`)).toMatch(
          /permission denied/,
        );
        // The app login holds nothing on the Console tables (nor `USAGE` on their schema).
        expect(
          await failure(ENGINE_APP(), `SELECT count(*) FROM oke_console.oke_operators`),
        ).toMatch(/permission denied for (table|schema)/);
      } finally {
        await persistence.close();
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("oke_app gets permission denied on a table declared `app: []`", async () => {
    for (const statement of [
      `SELECT count(*) FROM sealed_log`,
      `INSERT INTO sealed_log (id, line) VALUES ('1', 'x')`,
      `UPDATE sealed_log SET line = 'y'`,
      `DELETE FROM sealed_log`,
    ]) {
      expect(await failure(ENGINE_APP(), statement)).toMatch(/permission denied for table/);
    }
    // The Console login holds nothing here either: it inherits no role.
    expect(await failure(CONSOLE_ENGINE(), `SELECT count(*) FROM sealed_log`)).toMatch(
      /permission denied for table/,
    );
    // The migration role owns it and can use it.
    expect(
      await failure(ENGINE_MIGRATE(), `INSERT INTO sealed_log (id, line) VALUES ('1', 'x')`),
    ).toBeUndefined();
  });

  test("oke_app is denied on each Console table, for every statement", async () => {
    expect(okeConsoleTables).toHaveLength(6);
    for (const tbl of okeConsoleTables) {
      const [column] = (await as(ENGINE_MIGRATE(), (sql) =>
        sql.unsafe(
          `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'oke_console' AND table_name = '${tbl.name}' ORDER BY ordinal_position LIMIT 1`,
        ),
      )) as { name: string }[];
      for (const statement of [
        `SELECT count(*) FROM oke_console."${tbl.name}"`,
        `INSERT INTO oke_console."${tbl.name}" DEFAULT VALUES`,
        `UPDATE oke_console."${tbl.name}" SET "${column!.name}" = "${column!.name}"`,
        `DELETE FROM oke_console."${tbl.name}"`,
      ]) {
        expect([tbl.name, await failure(ENGINE_APP(), statement)]).toEqual([
          tbl.name,
          expect.stringMatching(/permission denied for (table|schema)/),
        ]);
      }
    }
  });

  test("the Console store reads and writes its tables as oke_console", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "oke-console-store-"));
    const env = {
      DATABASE_URL: ENGINE_APP(),
      CONSOLE_DATABASE_URL: CONSOLE_ENGINE(),
      VIEWER_DATABASE_URL: VIEWER_ENGINE(),
    };
    try {
      const first = await openConsolePersistence(cwd, { env, envSecret: "test-secret" });
      try {
        const op = await createOperator(first.operators, {
          email: "ops@example.com",
          name: "Ops",
          password: "Password1234!",
        });
        await first.persistOperator(op.id);
        await issueSession(
          first.sessions,
          { secret: first.secret },
          { id: op.id, plane: "operator", scopes: ["console:*"] },
        );
      } finally {
        await first.close();
      }
      // A second open hydrates what the first wrote: the rows are really in `oke_console`.
      const second = await openConsolePersistence(cwd, { env, envSecret: "test-secret" });
      try {
        expect([...second.operators.operators.values()].map((o) => o.email)).toEqual([
          "ops@example.com",
        ]);
        expect((await second.sessions.list()).sessions.length).toBeGreaterThanOrEqual(1);
      } finally {
        await second.close();
      }
      const users = (await as(CONSOLE_ENGINE(), (sql) =>
        sql.unsafe(`SELECT current_user AS u`),
      )) as { u: string }[];
      expect(users[0]?.u).toBe(names.console);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("the Console login holds exactly the privileges its tables declare for it", async () => {
    const preset = {
      read: ["select"],
      write: ["select", "insert", "update", "delete"],
    } as const;
    const declared = (grant: unknown): readonly string[] =>
      typeof grant === "string" ? preset[grant as keyof typeof preset] : (grant as string[]);
    await as(CONSOLE_ENGINE(), async (sql) => {
      for (const tbl of okeConsoleTables) {
        const want = declared((tbl.options as { grants: { console: unknown } }).grants.console);
        for (const privilege of ["select", "insert", "update", "delete"]) {
          const rows = (await sql.unsafe(
            `SELECT has_table_privilege(current_user, 'oke_console."${tbl.name}"', '${privilege}') AS yes`,
          )) as { yes: boolean }[];
          expect([tbl.name, privilege, rows[0]?.yes]).toEqual([
            tbl.name,
            privilege,
            want.includes(privilege),
          ]);
        }
      }
    });
  });

  test("oke_vault holds exactly the privileges the vault tables declare for it", async () => {
    await as(VAULT_ENGINE(), async (sql) => {
      for (const tbl of okeVaultTables) {
        const grant = (tbl.options as { grants: { vault: unknown } }).grants.vault;
        const want =
          grant === "write" ? ["select", "insert", "update", "delete"] : (grant as string[]);
        for (const privilege of ["select", "insert", "update", "delete"]) {
          const rows = (await sql.unsafe(
            `SELECT has_table_privilege(current_user, 'oke."${tbl.name}"', '${privilege}') AS yes`,
          )) as { yes: boolean }[];
          expect([tbl.name, privilege, rows[0]?.yes]).toEqual([
            tbl.name,
            privilege,
            want.includes(privilege),
          ]);
        }
      }
    });
  });

  test("only oke_vault can draw from the vault audit sequence", async () => {
    for (const [url, allowed] of [
      [VAULT_ENGINE(), true],
      [ENGINE_APP(), false],
      [CONSOLE_ENGINE(), false],
    ] as const) {
      const error = await failure(url, `SELECT nextval('oke.oke_vault_audit_seq_seq')`);
      expect(error === undefined).toBe(allowed);
    }
  });

  test("every engine table gives oke_app exactly the privileges it declares, and no more", async () => {
    const preset = {
      read: ["select"],
      write: ["select", "insert", "update", "delete"],
    } as const;
    const declared = (grant: unknown): readonly string[] =>
      typeof grant === "string" ? preset[grant as keyof typeof preset] : (grant as string[]);
    const all = [
      ...okeTables,
      ...okeAuthTables,
      ...okeOauthTables,
      ...okeVaultTables,
      ...okeConsoleTables,
    ];
    expect(all).toHaveLength(41);
    const consoleNames = new Set<string>(okeConsoleTables.map((tbl) => tbl.name));
    // Read through the migration login: the app login cannot even name a Console table.
    await as(ENGINE_MIGRATE(), async (sql) => {
      for (const tbl of all) {
        const qualified = consoleNames.has(tbl.name)
          ? `oke_console."${tbl.name}"`
          : `oke."${tbl.name}"`;
        const want = declared((tbl.options as { grants: { app: unknown } }).grants.app);
        for (const privilege of ["select", "insert", "update", "delete"]) {
          const rows = (await sql.unsafe(
            `SELECT has_table_privilege('${names.app}', '${qualified}', '${privilege}') AS yes`,
          )) as { yes: boolean }[];
          expect([tbl.name, privilege, rows[0]?.yes]).toEqual([
            tbl.name,
            privilege,
            want.includes(privilege),
          ]);
        }
      }
    });
  });

  test("the app and Console logins are denied on each vault table, and cannot become oke_vault", async () => {
    expect(okeVaultTables).toHaveLength(5);
    for (const tbl of okeVaultTables) {
      for (const statement of [
        `SELECT count(*) FROM oke."${tbl.name}"`,
        `INSERT INTO oke."${tbl.name}" DEFAULT VALUES`,
        `UPDATE oke."${tbl.name}" SET id = id`,
        `DELETE FROM oke."${tbl.name}"`,
      ]) {
        for (const url of [ENGINE_APP(), CONSOLE_ENGINE()]) {
          expect([tbl.name, await failure(url, statement)]).toEqual([
            tbl.name,
            // The Console login cannot even use schema `oke`.
            expect.stringMatching(
              url === ENGINE_APP()
                ? /permission denied for table/
                : /permission denied for schema oke/,
            ),
          ]);
        }
      }
    }
    for (const url of [ENGINE_APP(), CONSOLE_ENGINE()]) {
      expect(await failure(url, `SET ROLE "${names.vault}"`)).toMatch(/permission denied/);
    }
    // No role is a member of the vault login, and it is a member of none.
    const members = await as(adminUrl, (sql) =>
      sql.unsafe(
        `SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.roleid, m.member)
         JOIN pg_roles other ON other.oid = CASE WHEN r.oid = m.roleid THEN m.member ELSE m.roleid END
         WHERE r.rolname = '${names.vault}' AND other.rolname LIKE '%\\_${suffix}'`,
      ),
    );
    expect(members).toHaveLength(0);
    expect(await failure(VAULT_ENGINE(), `SELECT count(*) FROM sealed_log`)).toMatch(
      /permission denied for table/,
    );
    expect(await failure(VAULT_ENGINE(), "CREATE TABLE public.intruder (id int)")).toMatch(
      /permission denied/,
    );
  });

  test("the vault login runs the whole vault lifecycle, for global and tenant paths", async () => {
    const opened = await openBuiltinVaultAdapter({
      env: { DATABASE_URL: ENGINE_APP(), VAULT_DATABASE_URL: VAULT_ENGINE() },
      masterKey: "",
    });
    try {
      const vault = opened.adapter;
      const { masterKey } = await vault.initialize();
      await vault.unseal(masterKey);
      for (const path of ["GLOBAL_KEY", "t1/stripe"]) {
        await vault.set(path, `${path}-1`);
        await vault.set(path, `${path}-2`);
        expect((await vault.get(path))?.value).toBe(`${path}-2`);
      }
      expect((await vault.list()).map((e) => e.path).sort()).toEqual(["GLOBAL_KEY", "t1/stripe"]);
      const rotated = await vault.rotateMaster();
      expect(rotated.remaining).toBe(0);
      expect((await vault.get("t1/stripe"))?.value).toBe("t1/stripe-2");
      await vault.set("t1/old", "x", { expiresAt: new Date(Date.now() - 1000) });
      expect((await vault.purgeExpired()).count).toBe(1);
      expect(await vault.delete("GLOBAL_KEY")).toBe(true);
      expect(await vault.delete("t1/stripe")).toBe(true);
      expect((await vault.verifyAudit()).ok).toBe(true);
      expect((await vault.listAudit()).length).toBeGreaterThan(0);
      expect(await vault.purgeAuditBefore(new Date(Date.now() + 60_000))).toBeGreaterThan(0);
      await vault.seal();
      // The runtime driver, on the same login: what it stores is there at the next boot.
      const env = {
        DATABASE_URL: ENGINE_APP(),
        VAULT_DATABASE_URL: VAULT_ENGINE(),
        OKE_VAULT_MASTER_KEY: rotated.masterKey!,
      };
      const first = await builtinVaultDriver.open({ env });
      await first.set!("BOOTED", "value");
      await first.close!();
      const second = await builtinVaultDriver.open({ env });
      expect(second.get("BOOTED")).toBe("value");
      expect(await second.delete!("BOOTED")).toBe(true);
      await second.close!();
    } finally {
      await opened.close();
    }
  });

  test("a vault login that is refused or unreachable is reported, never the seed bag", async () => {
    const open = (url: string) =>
      builtinVaultDriver.open({
        env: { DATABASE_URL: ENGINE_APP(), VAULT_DATABASE_URL: url },
        secrets: { SEED: "seed" },
      });
    // The app login in the vault URL: no grant on the tables.
    await expect(open(ENGINE_APP())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const badPassword = new URL(VAULT_ENGINE());
    badPassword.password = "not-the-password";
    await expect(open(badPassword.href)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const nobody = new URL(VAULT_ENGINE());
    nobody.port = "1";
    await expect(open(nobody.href)).rejects.toMatchObject({
      code: "BACKEND_ERROR",
      message: "vault: cannot reach the database",
    });
  });

  test("a write the database refuses reaches the caller and is not kept", async () => {
    const env = { DATABASE_URL: ENGINE_APP(), VAULT_DATABASE_URL: VAULT_ENGINE() };
    const opened = await openBuiltinVaultAdapter({ env, masterKey: "" });
    // A store of its own, so the lifecycle test's key does not matter.
    await as(ENGINE_MIGRATE(), async (sql) => {
      await sql.unsafe(
        `TRUNCATE oke.oke_vault_secrets, oke.oke_vault_keys, oke.oke_vault_master CASCADE`,
      );
      await sql.unsafe(`UPDATE oke.oke_vault_status SET initialized = false`);
    });
    const { masterKey } = await opened.adapter.initialize();
    await opened.close();
    const bag = await builtinVaultDriver.open({
      env: { ...env, OKE_VAULT_MASTER_KEY: masterKey },
    });
    const revoke = `ON oke.oke_vault_secrets FROM "${names.vault}"`;
    await as(ENGINE_MIGRATE(), (sql) => sql.unsafe(`REVOKE INSERT, UPDATE ${revoke}`));
    try {
      await bag.set!("REFUSED", "value").then(
        () => expect.unreachable(),
        (error: Error & { code?: string }) => {
          expect(error.code).toBe("PERMISSION_DENIED");
          expect(error.message).not.toContain("oke_vault_secrets");
        },
      );
      expect(bag.get("REFUSED")).toBeUndefined();
      await expect(bag.delete!("REFUSED")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    } finally {
      await as(ENGINE_MIGRATE(), (sql) =>
        sql.unsafe(`GRANT INSERT, UPDATE ON oke.oke_vault_secrets TO "${names.vault}"`),
      );
      await bag.close!();
    }
  });

  test("a database nobody migrated gives OKE1115, which says to run migrations", async () => {
    const empty = await isolatedPostgres();
    if (empty === undefined) return;
    try {
      await expect(createPostgresJournalStore({ url: empty.url })).rejects.toMatchObject({
        code: 1115,
      });
      const cwd = await mkdtemp(join(tmpdir(), "oke-console-"));
      try {
        await expect(
          openConsolePersistence(cwd, {
            env: {
              DATABASE_URL: empty.url,
              CONSOLE_DATABASE_URL: empty.url,
              VIEWER_DATABASE_URL: empty.url,
            },
            envSecret: "test-secret",
          }),
        ).rejects.toMatchObject({ code: 1115 });
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    } finally {
      await empty.drop();
    }
  });
});
