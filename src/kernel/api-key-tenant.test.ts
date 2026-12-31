/**
 * An API key works only in the tenant it was made in, and holds a tenant role's
 * scope only while the role gives it. A booted app for each tenant source.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { AuthStoreUnavailableError } from "../auth/sessions.ts";
import { createTenant, createTenantStore } from "../auth/tenants.ts";
import { createApiKey } from "../auth/api-keys.ts";
import { roles } from "../auth/team-roles.ts";
import type { TenantAuthOptions } from "../auth/tenant-config.ts";
import { gate } from "../elements/gate.ts";
import { oke, type OkeOptions } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const SECRET = "api-key-tenant-secret";
const PASSWORD = "CorrectHorse1!";
const member = gate.policy("member", ({ auth }) => !!auth.verified);
const write = gate.scope("notes:write");
const read = gate.scope("notes:read");
const TEAM = roles({
  owner: ["notes:read", "notes:write"],
  viewer: ["notes:read"],
});

type Where = { readonly headers: Record<string, string>; readonly url: string };

/** How a request names a tenant, per source. */
const SOURCES: ReadonlyArray<{
  readonly name: string;
  readonly tenant: TenantAuthOptions;
  readonly at: (tenant: string | undefined) => Where;
}> = [
  { name: "claim", tenant: { source: "claim" }, at: () => where() },
  {
    name: "header",
    tenant: { source: "header" },
    at: (t) => where(t ? { "x-oke-tenant": t } : {}),
  },
  {
    name: "subdomain",
    tenant: { source: "subdomain" },
    at: (t) => where({ host: t ? `${t}.example.com` : "localhost" }),
  },
  {
    name: "resolve",
    tenant: {
      source: "resolve",
      resolve: ({ request }) => request?.headers.get("x-org"),
    },
    at: (t) => where(t ? { "x-org": t } : {}),
  },
  {
    name: "resolve, authoritative",
    tenant: {
      source: "resolve",
      authoritative: true,
      resolve: ({ request }) => request?.headers.get("x-org"),
    },
    at: (t) => where(t ? { "x-org": t } : {}),
  },
];

function where(headers: Record<string, string> = {}): Where {
  return { headers, url: "http://localhost" };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function boot(tenant: TenantAuthOptions, auth: Record<string, unknown> = {}) {
  resetBindings();
  resetFlowSeq();
  const tenants = { writes: ["auth:tenants"] };
  const keys = { writes: ["auth:api-keys"] };
  const post = (path: string, id: string, effects: object, run: (i: never, fx: never) => unknown) =>
    on(http.post(path).gate(member), flow(id, { effects, do: run as never }));
  post("/tenants", "tenants.create", tenants, (i, fx: any) => fx.auth.createTenant(i));
  post("/members", "members.add", tenants, (i, fx: any) => fx.auth.addMember(i));
  post("/members/role", "members.role", tenants, (i, fx: any) => fx.auth.setMemberRole(i));
  post("/members/remove", "members.remove", tenants, (i: any, fx: any) =>
    fx.auth.removeMember(i.tenantId, i.userId, i.keepKeys ? { keepKeys: true } : {}),
  );
  post("/roles", "roles.upsert", tenants, (i, fx: any) => fx.auth.upsertTenantRole(i));
  post("/switch", "tenants.switch", tenants, (i: any, fx: any) => fx.auth.switchTenant(i.tenantId));
  post("/keys", "keys.create", keys, (i, fx: any) => fx.auth.createApiKey(i));
  post("/keys/update", "keys.update", keys, (i: any, fx: any) =>
    fx.auth.updateApiKey(i.id, i.patch),
  );
  post("/keys/rotate", "keys.rotate", keys, (i: any, fx: any) => fx.auth.rotateApiKey(i.id));
  on(
    http.get("/write").gate(write),
    flow("notes.write", { do: (_i, fx) => ({ tenant: fx.tenant.id }) }),
  );
  on(
    http.get("/read").gate(read),
    flow("notes.read", { do: (_i, fx) => ({ tenant: fx.tenant.id }) }),
  );
  on(
    http.get("/unscoped").gate(write),
    flow("notes.unscoped", { tenantScoped: false, do: () => ({}) }),
  );

  const app = oke({
    name: "api-key-tenant",
    gate: {
      auth: {
        secret: SECRET,
        emailAndPassword: { enabled: true },
        tenant: { ...tenant, roles: TEAM },
        ...auth,
      },
      policies: [member, write, read],
    },
    env: "test",
    startScheduler: false,
  } as OkeOptions);
  await app.boot({ env: "test", startScheduler: false });
  cleanups.push(() => app.stop());
  return app;
}

type App = Awaited<ReturnType<typeof boot>>;

let caller = 0;

async function call(app: App, path: string, token?: string, body?: unknown, at: Where = where()) {
  const response = await app.fetch(
    new Request(`${at.url}${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": `198.51.100.${++caller % 250}`,
        ...at.headers,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }),
  );
  const json = (await response.json()) as {
    data?: any;
    error?: { data?: { reason?: string; scope?: string } };
  };
  return {
    status: response.status,
    data: json.data,
    reason: json.error?.data?.reason,
    scope: json.error?.data?.scope,
  };
}

async function signUp(app: App, email: string) {
  const res = await call(app, "/auth/sign-up/email", undefined, { email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.data as { accessToken: string; userId: string };
}

for (const source of SOURCES) {
  describe(`API keys and tenants, source ${source.name}`, () => {
    /** Ann owns acme; Eve is a viewer there and owns "mine". */
    async function setUp() {
      const app = await boot(source.tenant);
      const ann = await signUp(app, "ann@example.com");
      const eve = await signUp(app, "eve@example.com");
      expect((await call(app, "/tenants", ann.accessToken, { name: "A", id: "acme" })).status).toBe(
        200,
      );
      expect((await call(app, "/tenants", eve.accessToken, { name: "M", id: "mine" })).status).toBe(
        200,
      );

      /** A signed-in request of `who` inside `tenant`. */
      const session = async (who: { accessToken: string }, tenant: string) => {
        if (source.name !== "claim") return { token: who.accessToken, at: source.at(tenant) };
        const switched = await call(app, "/switch", who.accessToken, { tenantId: tenant });
        expect(switched.status).toBe(200);
        return { token: switched.data.accessToken as string, at: where() };
      };
      const as = async (
        who: { accessToken: string },
        tenant: string,
        path: string,
        body?: unknown,
      ) => {
        const s = await session(who, tenant);
        return call(app, path, s.token, body, s.at);
      };
      const add = async (userId: string, role: string) =>
        expect((await as(ann, "acme", "/members", { tenantId: "acme", userId, role })).status).toBe(
          200,
        );
      const role = async (userId: string, next: string) =>
        expect(
          (await as(ann, "acme", "/members/role", { tenantId: "acme", userId, role: next })).status,
        ).toBe(200);
      const key = async (who: { accessToken: string }, tenant: string, scopes: string[]) => {
        const made = await as(who, tenant, "/keys", { name: "ci", scopes });
        expect(made.status).toBe(200);
        return made.data as { secret: string; key: { id: string; tenantId: string | null } };
      };
      const use = (secret: string, tenant?: string, path = "/write") =>
        call(app, path, secret, undefined, source.at(tenant));
      return { app, ann, eve, as, add, role, key, use };
    }

    test("a key made in a tenant belongs to it and works there only", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "viewer");
      expect((await t.as(t.eve, "acme", "/write")).status).toBe(403);
      const made = await t.key(t.eve, "mine", ["notes:write"]);
      expect(made.key.tenantId).toBe("mine");
      const named = await t.use(made.secret, "mine");
      expect([named.status, named.data?.tenant]).toEqual([200, "mine"]);
      // No tenant named: the key's.
      const unnamed = await t.use(made.secret);
      expect([unnamed.status, unnamed.data?.tenant]).toEqual([200, "mine"]);
      // The claim source has no way to name another tenant.
      if (source.name === "claim") return;
      const other = await t.use(made.secret, "acme");
      expect([other.status, other.reason]).toEqual([403, "key_tenant"]);
    });

    test("a role scope lasts as long as the role gives it", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "owner");
      const made = await t.key(t.eve, "acme", ["notes:write", "notes:read"]);
      expect((await t.use(made.secret, "acme")).status).toBe(200);
      await t.role(t.eve.userId, "viewer");
      expect((await t.use(made.secret, "acme")).status).toBe(403);
      expect((await t.use(made.secret, "acme", "/read")).status).toBe(200);
      await t.role(t.eve.userId, "owner");
      expect((await t.use(made.secret, "acme")).status).toBe(200);
    });

    test("a role that loses the scope takes it from the key", async () => {
      const t = await setUp();
      const define = (scopes: string[]) =>
        t.as(t.ann, "acme", "/roles", { tenantId: "acme", roleName: "editor", scopes });
      expect((await define(["notes:write"])).status).toBe(200);
      await t.add(t.eve.userId, "editor");
      const made = await t.key(t.eve, "acme", ["notes:write"]);
      expect((await t.use(made.secret, "acme")).status).toBe(200);
      expect((await define([])).status).toBe(200);
      expect((await t.use(made.secret, "acme")).status).toBe(403);
    });

    test("a role scope is not held on a flow that is not tenant-scoped", async () => {
      const t = await setUp();
      const made = await t.key(t.eve, "mine", ["notes:write"]);
      expect((await t.use(made.secret, "mine", "/unscoped")).status).toBe(403);
    });

    test("keepKeys keeps the key as it was; without it the key is revoked", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "owner");
      const full = await t.key(t.eve, "acme", ["notes:write", "notes:read"]);
      const remove = (keepKeys: boolean) =>
        t.as(t.ann, "acme", "/members/remove", {
          tenantId: "acme",
          userId: t.eve.userId,
          keepKeys,
        });
      expect((await remove(true)).status).toBe(200);
      expect((await t.use(full.secret, "acme")).status).toBe(200);
      await t.add(t.eve.userId, "owner");
      expect((await remove(false)).status).toBe(200);
      expect((await t.use(full.secret, "acme")).status).toBe(401);
    });

    test("keepKeys does not give back a scope the role had taken", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "owner");
      const made = await t.key(t.eve, "acme", ["notes:write", "notes:read"]);
      await t.role(t.eve.userId, "viewer");
      expect(
        (
          await t.as(t.ann, "acme", "/members/remove", {
            tenantId: "acme",
            userId: t.eve.userId,
            keepKeys: true,
          })
        ).status,
      ).toBe(200);
      expect((await t.use(made.secret, "acme", "/read")).status).toBe(200);
      expect((await t.use(made.secret, "acme")).status).toBe(403);
    });

    test("a scope the caller cannot give is refused, not an error", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "viewer");
      const refused = await t.as(t.eve, "acme", "/keys", { name: "x", scopes: ["notes:write"] });
      expect([refused.status, refused.reason, refused.scope]).toEqual([
        403,
        "exceeds_scopes",
        "notes:write",
      ]);
      const made = await t.key(t.eve, "acme", ["notes:read"]);
      const widened = await t.as(t.eve, "acme", "/keys/update", {
        id: made.key.id,
        patch: { scopes: ["notes:read", "notes:write"] },
      });
      expect([widened.status, widened.reason, widened.scope]).toEqual([
        403,
        "exceeds_scopes",
        "notes:write",
      ]);
    });

    test("changing or rotating from another tenant keeps the key's tenant and takes no scope", async () => {
      const t = await setUp();
      await t.add(t.eve.userId, "viewer");
      const made = await t.key(t.eve, "acme", ["notes:read"]);
      const taken = await t.as(t.eve, "mine", "/keys/update", {
        id: made.key.id,
        patch: { scopes: ["notes:write"] },
      });
      expect([taken.status, taken.reason]).toEqual([403, "exceeds_scopes"]);
      const rotated = await t.as(t.eve, "mine", "/keys/rotate", { id: made.key.id });
      expect([rotated.status, rotated.data?.key.tenantId]).toEqual([200, "acme"]);
      expect((await t.use(made.secret, "acme", "/read")).status).toBe(401);
      expect((await t.use(rotated.data.secret, "acme", "/read")).status).toBe(200);
      expect((await t.use(rotated.data.secret, "acme")).status).toBe(403);
    });

    test("a role scope can be given again on update, in the key's tenant", async () => {
      const t = await setUp();
      const made = await t.key(t.eve, "mine", ["notes:read", "notes:write"]);
      const patch = { id: made.key.id, patch: { scopes: ["notes:write"] } };
      expect((await t.as(t.eve, "mine", "/keys/update", patch)).status).toBe(200);
      expect((await t.use(made.secret, "mine")).status).toBe(200);
    });
  });
}

describe("API keys and tenants, a database that does not answer", () => {
  test("503 when the role is needed, and only then", async () => {
    const tenants = createTenantStore();
    await createTenant(tenants, { name: "A", id: "acme", createdBy: "u1" });
    const app = await boot({ source: "header" }, { tenantStore: tenants });
    const make = (creatorScopes: string[]) =>
      createApiKey(app.apiKeys!, {
        plane: "user",
        name: "ci",
        scopes: ["notes:write"],
        creatorId: "u1",
        creatorScopes,
        ceiling: ["notes:write"],
        tenantId: "acme",
      });
    const fromRole = await make([]);
    const own = await make(["notes:write"]);
    tenants.access = async () => {
      throw new AuthStoreUnavailableError(new Error("down"));
    };
    expect((await call(app, "/write", fromRole.secret)).status).toBe(503);
    expect((await call(app, "/write", own.secret)).status).toBe(200);
  });
});
