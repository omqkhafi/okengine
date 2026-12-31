/**
 * Tenants in PostgreSQL, as the starters run it: the migration role makes the
 * tables and the apps log in as `oke_app`, so a missing grant fails here.
 * Restarts, two instances of one app at once, and the races between them.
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
import { clock, resetClocks } from "../elements/clock/declare.ts";
import { gate } from "../elements/gate.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import { okeAuthTables, okeTables, okeTenantTables } from "../tables/index.ts";
import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "../tables/test-helpers.ts";
import {
  createDirectory,
  directoryRoleMembers,
  directoryUsers,
} from "../console/server/directory.ts";
import { createApiKey, rotateApiKey, updateApiKey } from "./api-keys.ts";
import { roles as teamRoles } from "./team-roles.ts";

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
import { okeAuthTables, okeTables, okeTenantTables } from "${new URL("../tables/index.ts", import.meta.url).pathname}";
export const appSchema = schema({
  tables: [...okeTables, ...okeAuthTables, ...okeTenantTables],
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
  tables: [...okeTables, ...okeAuthTables, ...okeTenantTables],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
const SECRET = "tenants-postgres-secret";
const PASSWORD = "CorrectHorse1!";
const TEAM = teamRoles({ owner: ["notes:read", "notes:write"], viewer: ["notes:read"] });

/** The clock both instances read. */
let now = Date.now();

async function boot() {
  resetBindings();
  resetFlowSeq();
  resetStores();
  resetClocks();
  const member = gate.policy("member", ({ auth }) => !!auth.verified);
  const write = gate.scope("notes:write");
  clock.perTenant("digest", { every: "1h" });
  const route = (path: string, id: string, run: (input: never, fx: never) => unknown) =>
    on(
      http.post(path).gate(member),
      flow(id, { effects: { writes: ["auth:tenants"] }, do: run as never }),
    );
  route("/tenants", "tenants.create", (input, fx: any) => fx.auth.createTenant(input));
  route("/tenants/delete", "tenants.delete", (input: any, fx: any) =>
    fx.auth.deleteTenant(input.tenantId),
  );
  route("/members", "members.add", (input, fx: any) => fx.auth.addMember(input));
  route("/members/role", "members.role", (input, fx: any) => fx.auth.setMemberRole(input));
  route("/members/remove", "members.remove", (input: any, fx: any) =>
    fx.auth.removeMember(input.tenantId, input.userId, { keepKeys: input.keepKeys === true }),
  );
  route("/switch", "tenants.switch", (input: any, fx: any) => fx.auth.switchTenant(input.tenantId));
  const keys = (path: string, id: string, run: (input: never, fx: never) => unknown) =>
    on(
      http.post(path).gate(member),
      flow(id, { effects: { writes: ["auth:api-keys"] }, do: run as never }),
    );
  keys("/keys", "keys.create", (input, fx: any) => fx.auth.createApiKey(input));
  keys("/keys/update", "keys.update", (input: any, fx: any) =>
    fx.auth.updateApiKey(input.id, input.patch),
  );
  keys("/keys/rotate", "keys.rotate", (input: any, fx: any) => fx.auth.rotateApiKey(input.id));
  on(http.get("/write").gate(write), flow("notes.write", { do: () => ({ ok: true }) }));
  on(
    http.get("/who").gate(member),
    flow("who", { do: (_i, fx) => ({ tenant: fx.identity.tenant }) }),
  );
  const app = oke({
    name: "tenants-postgres",
    stores: [store.sql("app", { schema: appSchema })],
    gate: {
      auth: {
        secret: SECRET,
        emailAndPassword: { enabled: true },
        tenant: { roles: TEAM },
        now: () => now,
      },
      policies: [member, write],
    },
    env: "dev",
    startScheduler: false,
    fx: { now: () => now },
  });
  await app.boot({
    env: "dev",
    docker: false,
    startScheduler: false,
    config: {
      db: { driver: "bun" },
      drivers: {
        channel: { email: { dev: "console" } },
        clock: { dev: "postgres" },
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

let caller = 0;

async function call(app: App, path: string, token?: string, body?: unknown) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        "content-type": "application/json",
        // A new IP each time: the rate limits are not under test here.
        "x-forwarded-for": `198.51.100.${++caller % 250}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }),
  );
  const json = (await response.json()) as {
    data?: Record<string, string>;
    error?: { data?: Record<string, string> };
  };
  return {
    status: response.status,
    data: json.data ?? {},
    reason: json.error?.data?.["reason"],
  };
}

async function signUp(app: App, email: string) {
  const res = await call(app, "/auth/sign-up/email", undefined, {
    email,
    password: PASSWORD,
  });
  expect(res.status).toBe(200);
  return res.data as { accessToken: string; userId: string };
}

async function rows(statement: string): Promise<Array<Record<string, unknown>>> {
  const admin = new Bun.SQL(db!.url, { max: 1 });
  try {
    return [...(await admin.unsafe(statement))] as Array<Record<string, unknown>>;
  } finally {
    await admin.close();
  }
}

const digest = (tenant: string) =>
  rows(`SELECT status FROM oke.oke_crons WHERE name = 'digest#${tenant}'`);

describe.skipIf(!db)("tenants in PostgreSQL", () => {
  let root = "";
  const before = {
    url: process.env.DATABASE_URL,
    store: process.env.OKE_STORE_SQL_URL,
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "oke-tenants-"));
    await mkdir(join(root, "db"), { recursive: true });
    await symlink(
      new URL("../../node_modules", import.meta.url).pathname,
      join(root, "node_modules"),
    );
    await Bun.write(join(root, "okmodel.config.ts"), CONFIG);
    await Bun.write(join(root, "db/schema.ts"), SCHEMA);
    const provisioned = await provisionDevRoles({
      cwd: root,
      adminUrl: db!.url,
      roles,
    });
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

  test("a restart keeps tenants, members and per-tenant schedules", async () => {
    const first = await boot();
    const ann = await signUp(first, "ann@example.com");
    const made = await call(first, "/tenants", ann.accessToken, {
      name: "Acme",
      id: "acme",
    });
    expect(made.status).toBe(200);
    expect(await digest("acme")).toEqual([{ status: "active" }]);
    await stop(first);

    const second = await boot();
    expect(await digest("acme")).toEqual([{ status: "active" }]);
    const mal = await signUp(second, "mal@example.com");
    const taken = await call(second, "/tenants", mal.accessToken, {
      name: "X",
      id: "acme",
    });
    expect([taken.status, taken.reason]).toEqual([403, "tenant_exists"]);
    expect((await call(second, "/switch", ann.accessToken, { tenantId: "acme" })).status).toBe(200);
    expect(
      (
        await call(second, "/tenants/delete", ann.accessToken, {
          tenantId: "acme",
        })
      ).status,
    ).toBe(200);
    expect(await digest("acme")).toEqual([{ status: "orphaned" }]);
    await stop(second);
  }, 30_000);

  test("the Console reads users and roles a page at a time, after a restart too", async () => {
    const first = await boot();
    const ann = await signUp(first, "dir-ann@example.com");
    const bob = await signUp(first, "dir-bob@example.com");
    await call(first, "/tenants", ann.accessToken, { name: "Directory", id: "dir" });
    await call(first, "/members", ann.accessToken, {
      tenantId: "dir",
      userId: bob.userId,
      role: "viewer",
    });
    await stop(first);

    const second = await boot();
    const directory = createDirectory({
      identities: second.identities!,
      liveScopes: second.authBinding!.liveScopes!,
      tenant: second.gateAuth!.tenant!,
      tenantStore: second.gateAuth!.tenantStore!,
    });
    const page = await directoryUsers(directory, { search: "DIR-", limit: 1 });
    const rest = await directoryUsers(directory, { search: "DIR-", limit: 1, after: page.next! });
    expect([...page.users, ...rest.users].map((user) => user.id).sort()).toEqual(
      [ann.userId, bob.userId].sort(),
    );
    expect(rest.next).toBeNull();
    expect((await directoryUsers(directory, { search: bob.userId })).users[0]?.tenants).toEqual([
      { id: "dir", name: "Directory", role: "viewer", scopes: ["notes:read"] },
    ]);
    expect((await directoryUsers(directory, { search: "%" })).users).toEqual([]);
    expect((await directoryRoleMembers(directory, { search: "Directory" })).tenants).toEqual([
      {
        id: "dir",
        name: "Directory",
        roles: [
          { role: "owner", members: 1 },
          { role: "viewer", members: 1 },
        ],
      },
    ]);
    await stop(second);
  }, 30_000);

  test("a change from an older copy keeps another instance's rotation", async () => {
    const a = await boot();
    const owner = await signUp(a, "patch-owner@example.com");
    const made = await createApiKey(a.apiKeys!, {
      plane: "user",
      name: "ci",
      scopes: ["member"],
      creatorId: owner.userId,
      creatorScopes: ["member"],
      now: () => now,
    });
    const b = await boot();
    const rotated = await rotateApiKey(a.apiKeys!, made.row.id, { now: () => now });
    await updateApiKey(b.apiKeys!, made.row.id, { name: "renamed", ceiling: ["member"] });
    expect(
      await rows(`SELECT name, hash FROM oke.oke_api_keys WHERE id = '${made.row.id}'`),
    ).toEqual([{ name: "renamed", hash: rotated!.row.hash }]);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("a removal on one instance ends the member's sessions and keys on the other", async () => {
    const a = await boot();
    const b = await boot();
    const owner = await signUp(a, "owner@example.com");
    const bob = await signUp(a, "bob@example.com");
    await call(a, "/tenants", owner.accessToken, { name: "Two", id: "two" });
    const added = await call(a, "/members", owner.accessToken, {
      tenantId: "two",
      userId: bob.userId,
      role: "viewer",
    });
    expect(added.status).toBe(200);
    const there = (await call(b, "/switch", bob.accessToken, { tenantId: "two" })).data[
      "accessToken"
    ]!;
    const key = await createApiKey(a.apiKeys!, {
      plane: "user",
      name: "ci",
      scopes: ["member"],
      creatorId: bob.userId,
      creatorScopes: ["member"],
      tenantId: "two",
      now: () => now,
    });
    expect((await call(b, "/who", there)).status).toBe(200);
    expect((await call(b, "/who", key.secret)).status).toBe(200);

    const removed = await call(a, "/members/remove", owner.accessToken, {
      tenantId: "two",
      userId: bob.userId,
    });
    expect(removed.status).toBe(200);
    now += 61_000; // past the other instance's caches
    expect((await call(b, "/who", there)).status).toBe(401);
    expect((await call(b, "/who", key.secret)).status).toBe(401);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("a role lowered on one instance takes the scope from a key on the other", async () => {
    const a = await boot();
    const b = await boot();
    const owner = await signUp(a, "keys-owner@example.com");
    const bob = await signUp(a, "keys-bob@example.com");
    await call(a, "/tenants", owner.accessToken, { name: "Keys", id: "keys" });
    const member = { tenantId: "keys", userId: bob.userId };
    await call(a, "/members", owner.accessToken, { ...member, role: "owner" });
    const bobThere = async () =>
      (await call(a, "/switch", bob.accessToken, { tenantId: "keys" })).data["accessToken"]!;
    const made = (await call(a, "/keys", await bobThere(), {
      name: "ci",
      scopes: ["notes:write"],
    })) as unknown as { data: { secret: string; key: { id: string; tenantId: string } } };
    expect(made.data.key.tenantId).toBe("keys");
    const { secret, key } = made.data;
    expect((await call(b, "/write", secret)).status).toBe(200);

    await call(a, "/members/role", owner.accessToken, { ...member, role: "viewer" });
    expect((await call(a, "/write", secret)).status).toBe(403);
    now += 61_000; // past the other instance's caches
    expect((await call(b, "/write", secret)).status).toBe(403);

    // Kept on removal, it holds no more than it did: stored, so `b` sees it at once.
    const removed = await call(a, "/members/remove", owner.accessToken, {
      ...member,
      keepKeys: true,
    });
    expect(removed.status).toBe(200);
    expect((await call(b, "/who", secret)).status).toBe(200);
    expect((await call(b, "/write", secret)).status).toBe(403);
    expect(await rows(`SELECT scopes FROM oke.oke_api_keys WHERE id = '${key.id}'`)).toEqual([
      { scopes: "[]" },
    ]);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("a use on a stale instance undoes neither a rotation nor a narrowing", async () => {
    const a = await boot();
    const b = await boot();
    const ann = await signUp(a, "stale-ann@example.com");
    await call(a, "/tenants", ann.accessToken, { name: "Stale", id: "stale" });
    const there = (await call(a, "/switch", ann.accessToken, { tenantId: "stale" })).data[
      "accessToken"
    ]!;
    const make = async () =>
      (
        (await call(a, "/keys", there, { name: "ci", scopes: ["notes:write"] })) as unknown as {
          data: { secret: string; key: { id: string } };
        }
      ).data;

    const rotated = await make();
    expect((await call(b, "/write", rotated.secret)).status).toBe(200); // `b` now has a copy
    expect((await call(a, "/keys/rotate", there, { id: rotated.key.id })).status).toBe(200);
    expect((await call(b, "/write", rotated.secret)).status).toBe(401);
    expect((await call(a, "/write", rotated.secret)).status).toBe(401);

    const narrowed = await make();
    expect((await call(b, "/write", narrowed.secret)).status).toBe(200);
    const patch = { id: narrowed.key.id, patch: { scopes: [] } };
    expect((await call(a, "/keys/update", there, patch)).status).toBe(200);
    expect((await call(b, "/write", narrowed.secret)).status).toBe(403);
    expect((await call(a, "/write", narrowed.secret)).status).toBe(403);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("two owners leaving at once on two instances: one stays", async () => {
    const a = await boot();
    const b = await boot();
    const one = await signUp(a, "one@example.com");
    const two = await signUp(a, "other@example.com");
    for (let round = 0; round < 8; round++) {
      const tenantId = `race${round}`;
      await call(a, "/tenants", one.accessToken, {
        name: tenantId,
        id: tenantId,
      });
      const added = await call(a, "/members", one.accessToken, {
        tenantId,
        userId: two.userId,
        role: "owner",
      });
      expect(added.status).toBe(200);
      const both = await Promise.all([
        call(a, "/members/remove", one.accessToken, {
          tenantId,
          userId: one.userId,
        }),
        call(b, "/members/remove", two.accessToken, {
          tenantId,
          userId: two.userId,
        }),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
      expect(both.find((r) => r.status === 403)!.reason).toBe("last_owner");
      const owners = await rows(
        `SELECT user_id FROM oke.oke_tenant_members WHERE tenant_id = '${tenantId}' AND role = 'owner'`,
      );
      expect(owners).toHaveLength(1);
    }
    await stop(a);
    await stop(b);
  }, 30_000);

  test("two creations of one id at once on two instances: one wins", async () => {
    const a = await boot();
    const b = await boot();
    const one = await signUp(a, "c1@example.com");
    const two = await signUp(a, "c2@example.com");
    for (let round = 0; round < 8; round++) {
      const body = { name: "Dup", id: `dup${round}` };
      const both = await Promise.all([
        call(a, "/tenants", one.accessToken, body),
        call(b, "/tenants", two.accessToken, body),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
      expect(both.find((r) => r.status === 403)!.reason).toBe("tenant_exists");
      const members = await rows(
        `SELECT user_id FROM oke.oke_tenant_members WHERE tenant_id = 'dup${round}'`,
      );
      expect(members).toHaveLength(1);
    }
    await stop(a);
    await stop(b);
  }, 30_000);
});
