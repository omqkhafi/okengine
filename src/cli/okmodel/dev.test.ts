/**
 * `oke dev` on an OKModel app: the schema module changes, `okm push --json`
 * runs as a child process on the development target, and a failing push is one
 * status line (the session, the database, and the last good state stay).
 * An app not on OKModel has no schema push.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { schema, table, t } from "okmodel/pg";
import { connect } from "okmodel/pg/bun";
import { rlsTenancy } from "okmodel/tenancy";

import { OKE_DB_URL_ENV, type OkeDbRoleKey } from "../../drivers/pg-roles.ts";
import { okeSession } from "../../elements/store/session.ts";
import { roleNames } from "../../kernel/signed-db.fixture.ts";

import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { runDev, type DevOptions, type DevSession, type DevWatchFn } from "../dev.ts";
import { provisionDevRolesIntoStack } from "./roles.ts";
import { notesSchema, okModelApp, leaks, TAGS_TABLE, type OkModelFixture } from "./test-helpers.ts";

const db = await isolatedPostgres();
const url = db?.url ?? "";
const URL_VAR = "OKE_TEST_DEV_DB_URL";

const sessions: DevSession[] = [];
let app: OkModelFixture;
let savedVar: string | undefined;

beforeEach(async () => {
  savedVar = process.env[URL_VAR];
  process.env[URL_VAR] = url;
  app = await okModelApp({ urlVar: URL_VAR, schemaFile: "src/db/schema.ts" });
  await writeFile(
    join(app.root, "oke.config.ts"),
    `import { defineConfig } from ${JSON.stringify(join(import.meta.dir, "../../config/index.ts"))};
export default defineConfig({
  drivers: { store: { sql: { dev: "postgres", test: "pglite", prod: "postgres" } } },
});
`,
  );
});
afterEach(async () => {
  for (const s of sessions.splice(0)) s.stop();
  if (savedVar === undefined) delete process.env[URL_VAR];
  else process.env[URL_VAR] = savedVar;
  await app.cleanup();
});

const STUB: Pick<
  DevOptions,
  "images" | "credentials" | "composeUp" | "composeHealth" | "composeStop"
> = {
  images: { "store.sql": "postgres:16-alpine", "store.kv": "redis:7-alpine" },
  credentials: {
    "store.sql": { user: "oke", password: "test-password-not-in-yaml", database: "oke" },
  },
  composeUp: async () => {},
  composeHealth: async () =>
    new Map([
      ["store-sql", "ready"],
      ["store-kv", "ready"],
    ]),
  composeStop: () => {},
};

function controlledWatcher(): { watchFs: DevWatchFn; change(filename: string): void } {
  let listener: Parameters<DevWatchFn>[2] | undefined;
  return {
    watchFs: (_path, _options, next) => {
      listener = next;
      return { close() {} };
    },
    change(filename) {
      if (!listener) throw new Error("watcher not started");
      listener("change", filename);
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate()) && Date.now() < deadline) await Bun.sleep(50);
}

async function columns(table: string): Promise<string[]> {
  const sql = new Bun.SQL(url, { max: 1 });
  try {
    const rows = (await sql.unsafe(
      `select column_name from information_schema.columns where table_name = '${table}' order by 1`,
    )) as { column_name: string }[];
    return rows.map((r) => r.column_name);
  } finally {
    await sql.close();
  }
}

/** A signed `rlsTenancy` schema, and a config that declares the four logins. */
async function signedApp(names: Readonly<Record<OkeDbRoleKey, string>>): Promise<void> {
  const session = JSON.stringify(join(import.meta.dir, "../../elements/store/session.ts"));
  await app.schema(`import { schema, table, t } from "okmodel/pg";
import { rlsTenancy } from "okmodel/tenancy";
import { okeSession } from ${session};
export const session = okeSession({ keys: [process.env.OKE_CONTEXT_KEY] });
const notes = table("notes", { id: t.identity(), title: t.text() });
export const appSchema = schema({
  tables: [notes],
  tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
  session,
});
`);
  await writeFile(
    join(app.root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./src/db/schema.ts",
  database: process.env.MIGRATE_DATABASE_URL ?? process.env.${URL_VAR}!,
  roles: {
    migration: { name: "${names.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${names.app}", env: "DATABASE_URL" },
    console: { name: "${names.console}", env: "CONSOLE_DATABASE_URL", bypassRls: "Console data admin", memberOf: ["app"] },
    vault: { name: "${names.vault}", env: "VAULT_DATABASE_URL" },
  },
});
`,
  );
}

async function startDev(extra: Partial<DevOptions> = {}): Promise<{
  out: () => string;
  watcher: ReturnType<typeof controlledWatcher>;
}> {
  let out = "";
  const watcher = controlledWatcher();
  const result = await runDev({
    cwd: app.root,
    ...STUB,
    keepAlive: false,
    dryRun: false,
    appPort: 0,
    consolePort: 0,
    mcpPort: 0,
    silentClaim: true,
    stdinIsTTY: false,
    write: (t) => {
      out += t;
    },
    startApp: async () => ({ port: 0, url: new URL("http://127.0.0.1:9"), stop() {} }),
    serveConsole: async () => ({ port: 0, stop() {} }),
    serveMcp: async () => ({ port: 0, url: new URL("http://127.0.0.1:9"), stop() {} }),
    regenClient: async () => {},
    watchFs: watcher.watchFs,
    onReady: async (session) => {
      sessions.push(session);
    },
    ...extra,
  });
  expect(result.code).toBe(0);
  return { out: () => out, watcher };
}

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
  "oke dev on an OKModel app (real PostgreSQL)",
  () => {
    test("boot pushes with okm; a schema change pushes again", async () => {
      const { out, watcher } = await startDev();
      expect(out()).toContain("okm push (dev)");
      expect(await columns("notes")).toEqual(["id", "title"]);

      await app.schema(notesSchema(", pages: t.integer().nullable()", TAGS_TABLE));
      watcher.change("db/schema.ts");
      await waitFor(async () => (await columns("tags")).length > 0);
      expect(await columns("notes")).toEqual(["id", "pages", "title"]);
      expect(await columns("tags")).toEqual(["id", "label"]);
      await waitFor(() => out().includes("okm push (schema change)"));
      expect(out()).toContain("okm push (schema change)");
      expect(leaks(out(), url)).toEqual([]);
    });

    test("a failing push is one status line naming the file; the database stays; the next save pushes", async () => {
      const { out, watcher } = await startDev();
      const before = await columns("notes");

      await app.schema(`${notesSchema()}\nthrow new Error("boom mid-edit");\n`);
      watcher.change("db/schema.ts");
      await waitFor(() => out().includes("okm push (schema change) failed"));
      const lines = out()
        .split("\n")
        .filter((l) => l.includes("okm push (schema change) failed"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("src/db/schema.ts");
      expect(await columns("notes")).toEqual(before);

      await app.schema(notesSchema(", pages: t.integer().nullable()"));
      watcher.change("db/schema.ts");
      await waitFor(async () => (await columns("notes")).includes("pages"));
      expect(await columns("notes")).toEqual(["id", "pages", "title"]);
      expect(leaks(out(), url)).toEqual([]);
    });

    test("an rlsTenancy app on an empty database: the push writes the signing keys, and a scoped read runs", async () => {
      const signed = await isolatedPostgres();
      const names = roleNames();
      let appUrl = "";
      let contextKey = "";
      try {
        await signedApp(names);
        const { out } = await startDev({
          provisionRoles: async ({ cwd, stackEnv }) => {
            stackEnv.OKE_STORE_SQL_URL = signed!.url;
            const roles = await provisionDevRolesIntoStack({ cwd, stackEnv, roles: names });
            if (roles.ok) appUrl = roles.env[OKE_DB_URL_ENV.app]!;
            return roles;
          },
        });
        expect(out()).not.toContain("okm push (dev) failed");
        const written = await Bun.file(join(app.root, ".env.local")).text();
        contextKey = /^OKE_CONTEXT_KEY=(.+)$/m.exec(written)![1]!.replaceAll(/^"|"$/g, "");

        const session = okeSession({ keys: [contextKey] });
        const notes = table("notes", { id: t.identity(), title: t.text() });
        const client = connect(appUrl, {
          schema: schema({
            tables: [notes],
            tenancy: rlsTenancy({ key: "tenantId", type: "text" }),
            session,
          }),
          session,
          max: 1,
        });
        try {
          const scoped = (tenantId: string) =>
            client.with({ principal: "u1", kind: "user" }).for({ tenantId });
          await scoped("a").notes.insert({ title: "a-1" });
          expect((await scoped("a").notes.find({ limit: 5 })).map((n) => n.title)).toEqual(["a-1"]);
          expect(await scoped("b").notes.find({ limit: 5 })).toEqual([]);
        } finally {
          await client.close();
        }
      } finally {
        for (const s of sessions.splice(0)) s.stop();
        await signed?.drop();
        const admin = new Bun.SQL(OKE_TEST_POSTGRES_URL!, { max: 1 });
        try {
          for (const name of Object.values(names)) {
            await admin.unsafe(`DROP ROLE IF EXISTS "${name}"`).catch(() => undefined);
          }
        } finally {
          await admin.close();
        }
      }
    }, 60_000);
  },
);
