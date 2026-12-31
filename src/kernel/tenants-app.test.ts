/**
 * Tenants in a booted app: the tables, a restart, per-tenant schedules, what a
 * removal ends, the role checks at boot, and a database that does not answer.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { schema, t, table } from "okmodel/pg";

import { createApiKey } from "../auth/api-keys.ts";
import { roles } from "../auth/team-roles.ts";
import { AuthStoreUnavailableError } from "../auth/sessions.ts";
import { createTenant, createTenantStore } from "../auth/tenants.ts";
import { clock, resetClocks } from "../elements/clock/declare.ts";
import { gate } from "../elements/gate.ts";
import { resetStores, store } from "../elements/store/declare.ts";
import { engineTablesDir } from "../tables/test-helpers.ts";
import { oke, type OkeOptions } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const SECRET = "tenants-app-secret";
const PASSWORD = "CorrectHorse1!";
const appSchema = schema({
  tables: [table("notes", { id: t.text().primaryKey() })],
});
const member = gate.policy("member", ({ auth }) => !!auth.verified);
const TEAM = roles({ owner: ["notes:read"], viewer: ["notes:read"] });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  reset();
});

function reset(): void {
  resetBindings();
  resetFlowSeq();
  resetStores();
  resetClocks();
}

/** A database an app can restart on, with or without the tenant tables. */
async function database(options: { readonly tenants: boolean }): Promise<string> {
  const copy = await engineTablesDir({ auth: true, tenants: options.tenants });
  const before = [process.env.DATABASE_URL, process.env.OKE_PGLITE_URL] as const;
  process.env.DATABASE_URL = copy.dir;
  process.env.OKE_PGLITE_URL = copy.dir;
  cleanups.push(() => {
    for (const [key, value] of [
      ["DATABASE_URL", before[0]],
      ["OKE_PGLITE_URL", before[1]],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    copy.remove();
  });
  return copy.dir;
}

/** The app: `POST /tenants`, `DELETE /members`, `POST /members`, `GET /who`. */
function declare(): void {
  reset();
  clock.perTenant("digest", { every: "1h" });
  on(
    http.post("/tenants").gate(member),
    flow("tenants.create", {
      effects: { writes: ["auth:tenants"] },
      do: (input, fx) => fx.auth.createTenant(input as { name: string; id: string }),
    }),
  );
  on(
    http.post("/members").gate(member),
    flow("members.add", {
      effects: { writes: ["auth:tenants"] },
      do: (input, fx) =>
        fx.auth.addMember(input as { tenantId: string; userId: string; role: string }),
    }),
  );
  on(
    http.post("/members/remove").gate(member),
    flow("members.remove", {
      effects: { writes: ["auth:tenants"] },
      do: (input, fx) => {
        const { tenantId, userId, keepKeys } = input as {
          tenantId: string;
          userId: string;
          keepKeys?: boolean;
        };
        return fx.auth.removeMember(tenantId, userId, keepKeys ? { keepKeys } : {});
      },
    }),
  );
  on(
    http.post("/keys").gate(member),
    flow("keys.create", {
      effects: { writes: ["auth:api-keys"] },
      do: (_input, fx) => fx.auth.createApiKey({ name: "ci", scopes: ["member"] }),
    }),
  );
  on(
    http.post("/switch").gate(member),
    flow("tenants.switch", {
      effects: { writes: ["auth:tenants"] },
      do: (input, fx) => fx.auth.switchTenant((input as { tenantId: string }).tenantId),
    }),
  );
  on(
    http.get("/who").gate(member),
    flow("who", { do: (_i, fx) => ({ tenant: fx.identity.tenant }) }),
  );
}

async function boot(auth: Record<string, unknown> = {}) {
  declare();
  const app = oke({
    name: "tenants-app",
    stores: [store.sql("app", { schema: appSchema })],
    gate: {
      auth: {
        secret: SECRET,
        emailAndPassword: { enabled: true },
        tenant: { roles: TEAM },
        ...auth,
      },
      policies: [member],
    },
    env: "test",
    startScheduler: false,
  } as OkeOptions);
  await app.boot({ env: "test", startScheduler: false });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    const booted = app.bootResult?.store;
    await app.stop();
    await booted?.close();
  };
  cleanups.push(stop);
  return { app, stop };
}

type App = Awaited<ReturnType<typeof boot>>["app"];

let caller = 0;

async function call(app: App, path: string, token?: string, body?: unknown) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": `198.51.100.${++caller % 250}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }),
  );
  const json = (await response.json()) as {
    data?: Record<string, string>;
    error?: { code: string; data?: Record<string, string> };
  };
  return { status: response.status, data: json.data ?? {}, error: json.error };
}

async function signUp(app: App, email: string) {
  const res = await call(app, "/auth/sign-up/email", undefined, {
    email,
    password: PASSWORD,
  });
  expect(res.status).toBe(200);
  return res.data as { accessToken: string; userId: string };
}

const crons = async (app: App) =>
  (await app.bootResult!.clock!.store.list()).map((r) => [r.name, r.status]).sort();

describe("tenants in a booted app", () => {
  test("a SQL store without the tenant tables stops the boot with OKE1115", async () => {
    await database({ tenants: false });
    await expect(boot()).rejects.toThrow(/OKE1115[\s\S]*okeTenantTables/);
  });

  test("a restart keeps the tenant, so its id cannot be taken, and its schedules", async () => {
    await database({ tenants: true });
    const first = await boot();
    const ann = await signUp(first.app, "ann@example.com");
    expect(
      (
        await call(first.app, "/tenants", ann.accessToken, {
          name: "Acme",
          id: "acme",
        })
      ).status,
    ).toBe(200);
    expect(await crons(first.app)).toContainEqual(["digest#acme", "active"]);
    await first.stop();

    const second = await boot();
    expect(await crons(second.app)).toContainEqual(["digest#acme", "active"]);
    const mal = await signUp(second.app, "mal@example.com");
    const taken = await call(second.app, "/tenants", mal.accessToken, {
      name: "X",
      id: "acme",
    });
    expect(taken.status).toBe(403);
    expect(taken.error?.data?.["reason"]).toBe("tenant_exists");
  });

  test("removing a member ends their sessions there and the keys they made for it", async () => {
    await database({ tenants: true });
    const { app } = await boot({ tenant: { roles: TEAM, source: "claim" } });
    const ann = await signUp(app, "ann@example.com");
    const bob = await signUp(app, "bob@example.com");
    await call(app, "/tenants", ann.accessToken, { name: "Acme", id: "acme" });
    const unknown = await call(app, "/members", ann.accessToken, {
      tenantId: "acme",
      userId: "nobody",
      role: "viewer",
    });
    expect(unknown.error?.data?.["reason"]).toBe("unknown_user");
    for (const tenantId of ["acme"]) {
      const added = await call(app, "/members", ann.accessToken, {
        tenantId,
        userId: bob.userId,
        role: "viewer",
      });
      expect(added.status).toBe(200);
    }
    const inAcme = await call(app, "/switch", bob.accessToken, {
      tenantId: "acme",
    });
    const there = inAcme.data["accessToken"]!;
    const key = (tenantId: string | null) =>
      createApiKey(app.apiKeys!, {
        plane: "user",
        name: "ci",
        scopes: ["member"],
        creatorId: bob.userId,
        creatorScopes: ["member"],
        ...(tenantId ? { tenantId } : {}),
      });
    const tenantKey = await key("acme");
    const ownKey = await key(null);
    for (const token of [there, tenantKey.secret, ownKey.secret, bob.accessToken]) {
      expect((await call(app, "/who", token)).status).toBe(200);
    }

    const removed = await call(app, "/members/remove", ann.accessToken, {
      tenantId: "acme",
      userId: bob.userId,
    });
    expect(removed.status).toBe(200);
    expect((await call(app, "/who", there)).status).toBe(401);
    expect((await call(app, "/who", tenantKey.secret)).status).toBe(401);
    expect((await call(app, "/who", ownKey.secret)).status).toBe(200);
    expect((await call(app, "/who", bob.accessToken)).status).toBe(200);
  });

  test("gate.auth.tenant.roles needs an owner and known user-plane scopes", async () => {
    await database({ tenants: true });
    expect(() =>
      oke({
        name: "x",
        gate: { auth: { secret: SECRET, tenant: { roles: roles({}) } } },
      }),
    ).toThrow(/"owner" role is required/);
    for (const [scope, code] of [
      ["console:store.sql:write", /OKE140/],
      ["not a scope", /OKE140/],
    ] as const) {
      await expect(boot({ tenant: { roles: roles({ owner: [scope] }) } })).rejects.toThrow(code);
    }
  });

  test("tenant ids that cannot be read fail the boot", async () => {
    await database({ tenants: true });
    const tenantStore = createTenantStore();
    tenantStore.ids = () => Promise.reject(new AuthStoreUnavailableError(new Error("down")));
    await expect(boot({ tenantStore })).rejects.toThrow();
  });

  test("a database that does not answer is 503, not 'not a member'", async () => {
    await database({ tenants: true });
    const tenantStore = createTenantStore();
    await createTenant(tenantStore, {
      id: "acme",
      name: "Acme",
      createdBy: "boss",
    });
    tenantStore.access = () =>
      Promise.reject(new AuthStoreUnavailableError(new Error("connection refused")));
    const { app } = await boot({
      tenantStore,
      tenant: { roles: TEAM, source: "header", header: "x-tenant-id" },
    });
    const ann = await signUp(app, "ann@example.com");
    const res = await app.fetch(
      new Request("http://localhost/who", {
        headers: {
          authorization: `Bearer ${ann.accessToken}`,
          "x-tenant-id": "acme",
        },
      }),
    );
    expect(res.status).toBe(503);
  });
});
