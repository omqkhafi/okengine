/**
 * Sign-ins in PostgreSQL, as the starters run it: the migration role makes the
 * tables and the apps log in as `oke_app` with a password, so a missing grant
 * fails here. Restarts, and two instances of one app running at once.
 *
 * Needs `OKE_TEST_POSTGRES_URL` (an admin login).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { runOkm } from "../cli/okmodel/okm.ts";
import { provisionDevRoles } from "../cli/okmodel/roles.ts";
import { devRoleUrls, OKE_DB_URL_ENV } from "../drivers/pg-roles.ts";
import { gate } from "../elements/gate.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { oke } from "../kernel/app.ts";
import { resetFlowSeq } from "../kernel/flow.ts";
import { resetBindings } from "../kernel/on.ts";
import { magicLink } from "../plugins/magic-link.ts";
import { okeAuthTables, okeTables } from "../tables/index.ts";
import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";

const db = await isolatedPostgres();
const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
const roles = {
  migrate: `oke_migrate_${suffix}`,
  app: `oke_app_${suffix}`,
  console: `oke_console_${suffix}`,
  vault: `oke_vault_${suffix}`,
  viewer: `oke_viewer_${suffix}`,
} as const;
const urls: Record<string, string> = db ? devRoleUrls(db.url, roles) : {};

const SCHEMA = `import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { okeAuthTables, okeTables } from "${new URL("../tables/index.ts", import.meta.url).pathname}";
export const appSchema = schema({
  tables: [...okeTables, ...okeAuthTables],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
`;

const CONFIG = `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./db/schema.ts",
  migrations: "./db/migrations",
  database: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL!,
  roles: {
    migration: { name: "${roles.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${roles.app}", env: "DATABASE_URL" },
    reporting: { name: "${roles.viewer}", env: "VIEWER_DATABASE_URL" },
    console: { name: "${roles.console}", env: "CONSOLE_DATABASE_URL", memberOf: [{ role: "app", inherit: false }] },
    vault: { name: "${roles.vault}", env: "VAULT_DATABASE_URL" },
  },
});
`;

const appSchema = schema({
  tables: [...okeTables, ...okeAuthTables],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
const SECRET = "sign-ins-postgres-secret";
const PASSWORD = "CorrectHorse1!";
const WINDOW_MS = 60_000;

/** The clock both instances read. */
let now = Date.now();

async function boot(name: string) {
  resetBindings();
  resetFlowSeq();
  resetStores();
  const app = oke({
    name,
    stores: [store.sql("app", { schema: appSchema })],
    gate: {
      auth: { secret: SECRET, emailAndPassword: { enabled: true }, now: () => now },
      policies: [gate.policy("member", ({ auth }) => !!auth.verified)],
    },
    env: "dev",
    registry: "ignore",
    startScheduler: false,
    fx: { now: () => now },
  }).plug(magicLink({ exposeDevToken: true, now: () => now }));
  await app.boot({
    env: "dev",
    docker: false,
    startScheduler: false,
    config: {
      db: { driver: "bun" },
      drivers: {
        channel: { email: { dev: "console" } },
        journal: { dev: "postgres" },
        signal: { dev: "postgres" },
        store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
      },
    },
  });
  return app;
}

type App = Awaited<ReturnType<typeof boot>>;

async function stop(app: App): Promise<void> {
  const booted = app.bootResult?.store;
  await app.stop();
  await booted?.close();
}

async function post(app: App, path: string, body: unknown) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const json = (await response.json()) as { data?: Record<string, string> };
  return { status: response.status, data: json.data ?? {} };
}

const me = async (app: App, accessToken: string) =>
  (
    await app.fetch(
      new Request("http://localhost/auth/me", {
        headers: { authorization: `Bearer ${accessToken}` },
      }),
    )
  ).status;

async function signUp(app: App, email: string) {
  const res = await post(app, "/auth/sign-up/email", { email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.data as { accessToken: string; refreshToken: string; userId: string };
}

describe.skipIf(!db)("sign-ins in PostgreSQL", () => {
  let root = "";
  const before = { url: process.env.DATABASE_URL, store: process.env.OKE_STORE_SQL_URL };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oke-sign-ins-"));
    await mkdir(join(root, "db"), { recursive: true });
    await symlink(
      new URL("../../node_modules", import.meta.url).pathname,
      join(root, "node_modules"),
    );
    await Bun.write(join(root, "okmodel.config.ts"), CONFIG);
    await Bun.write(join(root, "db/schema.ts"), SCHEMA);
    const provisioned = await provisionDevRoles({ cwd: root, adminUrl: db!.url, roles });
    if (!provisioned.ok) throw new Error("database roles failed");
    const pushed = await runOkm(root, ["push"], { overlay: urls });
    if (pushed.envelope?.ok !== true) throw new Error(`okm push failed: ${JSON.stringify(pushed)}`);
    process.env.DATABASE_URL = urls[OKE_DB_URL_ENV.app];
    process.env.OKE_STORE_SQL_URL = urls[OKE_DB_URL_ENV.app];
  }, 60_000);

  afterAll(async () => {
    for (const [key, value] of [
      ["DATABASE_URL", before.url],
      ["OKE_STORE_SQL_URL", before.store],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db?.drop();
    const admin = new Bun.SQL(OKE_TEST_POSTGRES_URL!, { max: 1 });
    for (const role of Object.values(roles)) {
      await admin.unsafe(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
    }
    await admin.close();
    if (root !== "") await rm(root, { recursive: true, force: true });
  });

  test("a restart keeps sign-ins, and keeps revoked ones revoked", async () => {
    const first = await boot("sign-ins-restart");
    const kept = await signUp(first, "kept@example.com");
    const gone = await signUp(first, "gone@example.com");
    expect((await post(first, "/auth/revoke", { refreshToken: gone.refreshToken })).status).toBe(
      200,
    );
    await stop(first);

    const second = await boot("sign-ins-restart");
    expect(await me(second, kept.accessToken)).toBe(200);
    expect((await post(second, "/auth/refresh", { refreshToken: kept.refreshToken })).status).toBe(
      200,
    );
    expect(await me(second, gone.accessToken)).toBe(401);
    expect(
      (await post(second, "/auth/refresh", { refreshToken: gone.refreshToken })).status,
    ).not.toBe(200);
    await stop(second);
  }, 30_000);

  test("a sign-up on one instance works on the other; a sign-out reaches it within 60 s", async () => {
    const a = await boot("sign-ins-two");
    const b = await boot("sign-ins-two");
    const user = await signUp(a, "two@example.com");

    expect(await me(b, user.accessToken)).toBe(200);
    const signIn = await post(b, "/auth/sign-in/email", {
      email: "two@example.com",
      password: PASSWORD,
    });
    expect(signIn.status).toBe(200);
    expect(signIn.data["userId"]).toBe(user.userId);

    expect((await post(a, "/auth/revoke", { refreshToken: user.refreshToken })).status).toBe(200);
    expect(await me(a, user.accessToken)).toBe(401);
    now += WINDOW_MS;
    expect(await me(b, user.accessToken)).toBe(401);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one refresh token used on both at once: one new pair, the family revoked", async () => {
    const a = await boot("sign-ins-rotate");
    const b = await boot("sign-ins-rotate");
    const user = await signUp(a, "rotate@example.com");
    const both = await Promise.all(
      [a, b].map((app) => post(app, "/auth/refresh", { refreshToken: user.refreshToken })),
    );
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    const won = both.find((r) => r.status === 200)!.data["refreshToken"];
    expect((await post(a, "/auth/refresh", { refreshToken: won })).status).not.toBe(200);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one magic link used on both at once signs in once", async () => {
    const a = await boot("sign-ins-code");
    const b = await boot("sign-ins-code");
    const asked = await post(a, "/auth/magic-link/request", { email: "code@example.com" });
    const token = asked.data["devToken"];
    const both = await Promise.all(
      [a, b].map((app) => post(app, "/auth/magic-link/verify", { token })),
    );
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one email signed up on both at once makes one user", async () => {
    const a = await boot("sign-ins-email");
    const b = await boot("sign-ins-email");
    const both = await Promise.all(
      [a, b].map((app) =>
        post(app, "/auth/sign-up/email", { email: "same@example.com", password: PASSWORD }),
      ),
    );
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(both.find((r) => r.status !== 200)!.status).toBeLessThan(500);
    await stop(a);
    await stop(b);
  }, 30_000);
});
