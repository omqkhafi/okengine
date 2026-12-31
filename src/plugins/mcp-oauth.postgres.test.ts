/**
 * The MCP OAuth server in PostgreSQL, as the starters run it: the migration role
 * makes the tables and the apps log in as `oke_app`, so a missing grant fails
 * here. Restarts, two instances of one app, and the races between them.
 *
 * Needs `OKE_TEST_POSTGRES_URL` (an admin login).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { runOkm } from "../cli/okmodel/okm.ts";
import { provisionDevRoles } from "../cli/okmodel/roles.ts";
import { devRoleUrls, OKE_DB_URL_ENV } from "../drivers/pg-roles.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { okeAuthTables, okeOauthTables, okeTables } from "../tables/index.ts";
import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import { magicLink } from "./magic-link.ts";
import {
  authorize,
  client,
  grant,
  instance,
  jwks,
  pkce,
  type HarnessOptions,
  type Instance,
} from "./mcp-oauth-harness.ts";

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
import { okeAuthTables, okeOauthTables, okeTables } from "${new URL("../tables/index.ts", import.meta.url).pathname}";
export const appSchema = schema({
  tables: [...okeTables, ...okeAuthTables, ...okeOauthTables],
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
  tables: [...okeTables, ...okeAuthTables, ...okeOauthTables],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});

describe.skipIf(!db)("mcpOauth in PostgreSQL, as oke_app", () => {
  let root: string;
  const before = { url: process.env.DATABASE_URL, store: process.env.OKE_STORE_SQL_URL };
  const running: Instance[] = [];
  /** Moves forward only. */
  let time = Date.now();
  const now = () => time;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oke-mcp-oauth-"));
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

  afterEach(async () => {
    for (const at of running.splice(0)) {
      const booted = at.app.bootResult?.store;
      await at.app.stop();
      await booted?.close();
    }
  });

  /** One instance with its own connections to the shared database. */
  async function boot(over: HarnessOptions = {}): Promise<Instance> {
    resetStores();
    const at = await instance({
      now,
      env: "dev",
      stores: [store.sql("app", { schema: appSchema })],
      config: {
        db: { driver: "bun" },
        drivers: {
          channel: { email: { dev: "console" } },
          journal: { dev: "postgres" },
          signal: { dev: "postgres" },
          store: { sql: { dev: "postgres" }, kv: { dev: "memory" } },
        },
      },
      ...over,
    });
    running.push(at);
    return at;
  }

  const statuses = (results: ReadonlyArray<{ status: number }>) =>
    results.map((r) => r.status).sort((a, b) => a - b);

  test("two instances that start together sign with one key", async () => {
    const a = await boot();
    const b = await boot();
    const [first, second] = await Promise.all([jwks(a), jwks(b)]);
    expect(first.keys).toHaveLength(1);
    expect(second.keys.map((k) => k.kid)).toEqual(first.keys.map((k) => k.kid));
    expect(first.keys[0]!.d).toBeUndefined();
  });

  test("a restart keeps keys, tokens and consents", async () => {
    const user = () => "restarted";
    const first = await boot({ user });
    const agent = await client();
    const tokens = await agent.signIn(first);
    const kids = (await jwks(first)).keys.map((k) => k.kid);

    const second = await boot({ user });
    expect((await jwks(second)).keys.map((k) => k.kid)).toEqual(kids);
    expect(await agent.call(second, tokens.access)).toBe(200);
    expect((await agent.refresh(second, tokens.refresh)).status).toBe(200);
    // Consent is not asked again: authorize redirects straight back with a code.
    const again = await authorize(second, (await pkce()).challenge);
    expect(new URL(again.headers.get("location")!).searchParams.get("code")).toBeTruthy();
  });

  test("a code exchanged on two instances at once works once", async () => {
    const user = () => "code-race";
    const a = await boot({ user });
    const b = await boot({ user });
    const agent = await client();
    const held = await grant(a);
    const results = await Promise.all([a, b, a, b, a, b].map((at) => agent.exchange(at, held)));
    expect(statuses(results)).toEqual([200, 400, 400, 400, 400, 400]);
    // The replay ends what the one caller got.
    const winner = results.find((r) => r.status === 200)!;
    expect((await agent.refresh(a, winner.refresh)).status).toBe(400);
  });

  test("a refresh token used on two instances at once works once", async () => {
    const user = () => "refresh-race";
    const a = await boot({ user });
    const b = await boot({ user });
    const agent = await client();
    const tokens = await agent.signIn(a);
    const results = await Promise.all(
      [a, b, a, b, a, b].map((at) => agent.refresh(at, tokens.refresh)),
    );
    expect(statuses(results)).toEqual([200, 400, 400, 400, 400, 400]);
    const winner = results.find((r) => r.status === 200)!;
    expect((await agent.refresh(b, winner.refresh)).status).toBe(400);
    time += 2 * 60_000;
    expect(await agent.call(a, winner.access)).toBe(401);
    expect(await agent.call(b, winner.access)).toBe(401);
  });

  test("a consent is answered once across instances", async () => {
    const user = () => "consent-race";
    const a = await boot({ user });
    const b = await boot({ user });
    const response = await authorize(a, (await pkce()).challenge);
    const pendingId = new URL(response.headers.get("location")!).searchParams.get("consent")!;
    const answers = await Promise.allSettled([
      a.flows.approve({ pendingId, userId: user() }),
      b.flows.approve({ pendingId, userId: user() }),
      b.flows.deny({ pendingId, userId: user() }),
    ]);
    expect(answers.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  test("a consent revoked on one instance ends the tokens on the other", async () => {
    const user = () => "revoker";
    const a = await boot({ user });
    const b = await boot({ user });
    const agent = await client();
    const tokens = await agent.signIn(a);
    expect(await agent.call(b, tokens.access)).toBe(200);
    expect(await b.flows.list({ userId: user() })).toHaveLength(1);

    await a.flows.revoke({ userId: user(), clientId: "https://client.example.com/oauth.json" });
    expect(await a.flows.list({ userId: user() })).toEqual([]);
    expect(await agent.call(a, tokens.access)).toBe(401);
    expect((await agent.refresh(b, tokens.refresh)).status).toBe(400);
    time += 61_000;
    expect(await agent.call(b, tokens.access)).toBe(401);
  });

  test("a reclaimed account keeps no OAuth grant", async () => {
    let userId: string | undefined;
    const at = await boot({
      user: () => userId,
      emailAndPassword: true,
      plugins: [magicLink({ exposeDevToken: true, now })],
    });
    const post = async (path: string, body: unknown) => {
      const response = await at.app.fetch(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: Record<string, string> }).data;
    };
    const email = "planted@example.com";
    userId = (await post("/auth/sign-up/email", { email, password: "CorrectHorse1!" }))["userId"];
    const agent = await client();
    const tokens = await agent.signIn(at);

    const asked = await post("/auth/magic-link/request", { email });
    await post("/auth/magic-link/verify", { token: asked["devToken"] });
    expect(await agent.call(at, tokens.access)).toBe(401);
    expect((await agent.refresh(at, tokens.refresh)).status).toBe(400);
    expect(await at.flows.list({ userId: userId! })).toEqual([]);
  });
});
