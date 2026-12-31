/**
 * App auth on the Principal: what each path builds through `identityOf`, and
 * scopes that follow the source on the next request.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { createApiKey, createApiKeyStore, revokeApiKey } from "../auth/api-keys.ts";
import { emitAuthChange, SCOPE_CACHE_TTL_MS, type UserScopeSource } from "../auth/live-scopes.ts";
import { createAsStores, cryptoId, type AsStoreBundle } from "../auth/oauth-as/http.ts";
import { createKeyring } from "../auth/oauth-as/keys.ts";
import { createDpopSigner, jwkThumbprint, signAccessToken } from "../auth/oauth-as/crypto.ts";
import { createRoleStore, scopesForRoles, setRoleGrants, upsertRole } from "../auth/roles.ts";
import {
  createSessionStore,
  issueSessionWithScopes,
  rotateRefresh,
  type SessionStore,
} from "../auth/sessions.ts";
import {
  addMember,
  createTenant,
  createTenantStore,
  removeMember,
  upsertTenantRole,
} from "../auth/tenants.ts";
import { gate } from "../elements/gate.ts";
import { mcpOauth } from "../plugins/mcp-oauth.ts";
import { oke } from "./app.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const SECRET = "app-auth-live-secret";
const RESOURCE = "https://api.example.com/mcp";
const read = gate.scope("notes:read");
const catalog = ["notes:read", "notes:write"];

interface Who {
  id: string;
  kind: string;
  tenant: string | null;
  scopes: string[];
  actor: string | null;
}

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

/** A token of an Authorization Server's store, as its token endpoint would issue it. */
async function issueToken(grants: AsStoreBundle["grants"], scope: string[], jkt: string | null) {
  const issuer = "https://api.example.com";
  const key = await createKeyring({
    grants,
    issuer,
    secret: () => SECRET,
    now: () => 1_000_000,
  }).signing();
  const jti = cryptoId();
  const familyId = cryptoId();
  const grant = { familyId, userId: "u1", clientId: "claude", resource: RESOURCE, scope, jkt };
  const code = {
    id: cryptoId(),
    codeHash: cryptoId(),
    ...grant,
    redirectUri: "https://client.example.com/callback",
    codeChallenge: "c",
    expiresAt: 2_000_000,
    consumedAt: null,
    createdAt: 1_000_000,
  };
  await grants.addCode(code);
  const times = { expiresAt: 2_000_000, revokedAt: null };
  await grants.redeemCode(
    code.id,
    {
      access: { id: jti, ...grant, ...times, createdAt: 1_000_000 },
      refresh: { id: cryptoId(), ...grant, ...times, hash: cryptoId(), usedAt: null },
    },
    1_000_000,
    2_000_000,
  );
  const token = await signAccessToken(key, {
    iss: issuer,
    sub: "u1",
    client_id: "claude",
    aud: RESOURCE,
    scope: scope.join(" "),
    iat: 1_000,
    exp: 2_000,
    jti,
    ...(jkt ? { cnf: { jkt } } : {}),
  });
  return { token, jti, familyId };
}

/** An app with `/who` (any signed-in caller) and `/notes` (needs `notes:read`). */
async function boot(options: {
  now: () => number;
  scopes?: UserScopeSource;
  sessions: SessionStore;
  apiKeys?: ReturnType<typeof createApiKeyStore>;
  tenants?: ReturnType<typeof createTenantStore>;
  /** Read the tenant from `x-tenant-id` (membership checked) instead of the token claim. */
  tenantHeader?: boolean;
  oauth?: AsStoreBundle["grants"];
}) {
  resetBindings();
  resetFlowSeq();
  const member = gate.policy("member", ({ auth }) => !!auth.verified);
  on(
    http.get("/who").gate(member),
    flow("who", {
      do: (_i, fx): Who => ({
        id: fx.identity.id,
        kind: fx.identity.kind,
        tenant: fx.identity.tenant,
        scopes: [...fx.identity.scopes].sort(),
        actor: fx.identity.actor ?? null,
      }),
    }),
  );
  on(http.get("/notes").gate(read), flow("notes", { do: () => ({ ok: true }) }));
  const app = oke({
    name: "app-auth-live",
    gate: {
      auth: {
        secret: SECRET,
        sessions: options.sessions,
        ...(options.apiKeys ? { apiKeyStore: options.apiKeys } : {}),
        ...(options.tenants
          ? {
              tenant: options.tenantHeader
                ? { source: "header" as const, header: "x-tenant-id" }
                : true,
              tenantStore: options.tenants,
            }
          : {}),
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.oauth ? { oauthResource: { stores: options.oauth, resource: RESOURCE } } : {}),
        now: options.now,
        http: false,
      },
      policies: [member, read],
    },
    env: "test",
    startScheduler: false,
  });
  await app.boot({ env: "test", gates: [member, read], startScheduler: false });
  stop = () => app.stop();
  const call = (path: string, authorization?: string, headers: Record<string, string> = {}) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { ...(authorization ? { authorization } : {}), ...headers },
      }),
    );
  const who = async (authorization: string): Promise<Who> =>
    ((await (await call("/who", authorization)).json()) as { data: Who }).data;
  return { call, who };
}

describe("app auth — the Principal each path builds", () => {
  test("user session: user:<id> with the session's scopes and tenant", async () => {
    const now = () => 1_000_000;
    const tenants = createTenantStore();
    await createTenant(tenants, { name: "Acme", createdBy: "u1", id: "t1" });
    const sessions = createSessionStore();
    const issued = await issueSessionWithScopes(
      sessions,
      { secret: SECRET, now },
      { id: "u1", plane: "user", scopes: ["notes:read"], tenantId: "t1" },
    );
    const app = await boot({ now, sessions, tenants, scopes: () => ["notes:read"] });
    expect(await app.who(`Bearer ${issued.accessToken}`)).toEqual({
      id: "u1",
      kind: "user",
      tenant: "t1",
      // The creator is the tenant's owner, so the tenant scopes come with it.
      scopes: ["notes:read", "tenant:delete", "tenant:members", "tenant:roles"],
      actor: null,
    });
  });

  test("API key: service:<key id> with the key's own scopes, never its creator's", async () => {
    const now = () => 1_000_000;
    const tenants = createTenantStore();
    await createTenant(tenants, { name: "Acme", createdBy: "boss", id: "t1" });
    await upsertTenantRole(tenants, {
      tenantId: "t1",
      roleName: "writer",
      scopes: ["notes:write"],
      catalog,
    });
    await addMember(tenants, { tenantId: "t1", userId: "u1", role: "writer" });
    const apiKeys = createApiKeyStore();
    const key = await createApiKey(apiKeys, {
      plane: "user",
      name: "ci",
      scopes: ["notes:read"],
      creatorId: "u1",
      creatorScopes: ["notes:read", "notes:write"],
      tenantId: "t1",
      id: "key_1",
      now,
    });
    const app = await boot({ now, sessions: createSessionStore(), apiKeys, tenants });
    expect(await app.who(`Bearer ${key.secret}`)).toEqual({
      id: "service:key_1",
      kind: "service",
      tenant: "t1",
      scopes: ["notes:read"], // the creator's tenant role (notes:write) is not lent to the key
      actor: "u1",
    });
  });

  test("OAuth token: the user it was issued for, narrowed to the token and to what the user holds", async () => {
    const now = () => 1_000_000;
    const oauth = createAsStores();
    const sign = (scope: string[], jkt: string | null) => issueToken(oauth.grants, scope, jkt);
    // The user holds read only; the token asks for read and write.
    const app = await boot({
      now,
      sessions: createSessionStore(),
      oauth: oauth.grants,
      scopes: () => ["notes:read"],
    });
    const plain = await sign(["notes:read", "notes:write"], null);
    expect(await app.who(`Bearer ${plain.token}`)).toEqual({
      id: "u1",
      kind: "user",
      tenant: null,
      scopes: ["notes:read"],
      actor: null,
    });

    // A token bound to a DPoP key is refused without the proof, accepted with it.
    const signer = await createDpopSigner();
    const bound = await sign(["notes:read"], await jwkThumbprint(signer.publicJwk));
    expect((await app.call("/who", `DPoP ${bound.token}`)).status).toBe(401);
    const proof = await signer.prove({
      htm: "GET",
      // The client signs the public URL; the app sees its own.
      htu: "https://api.example.com/who",
      now: now(),
      accessToken: bound.token,
    });
    expect((await app.call("/who", `DPoP ${bound.token}`, { dpop: proof })).status).toBe(200);

    // Revoking the row ends the token.
    await oauth.grants.revokeFamily(plain.familyId, now());
    expect((await app.call("/who", `Bearer ${plain.token}`)).status).toBe(401);
  });

  test("OAuth token never takes tenant-role scopes outside what it was granted", async () => {
    const now = () => 1_000_000;
    const tenants = createTenantStore();
    await createTenant(tenants, { name: "Acme", createdBy: "boss", id: "t1" });
    await upsertTenantRole(tenants, {
      tenantId: "t1",
      roleName: "writer",
      scopes: ["notes:write"],
      catalog,
    });
    await addMember(tenants, { tenantId: "t1", userId: "u1", role: "writer" });
    const oauth = createAsStores();
    const { token } = await issueToken(oauth.grants, ["notes:read"], null);
    const app = await boot({
      now,
      sessions: createSessionStore(),
      tenants,
      tenantHeader: true,
      oauth: oauth.grants,
      scopes: () => ["notes:read", "notes:write"],
    });
    const res = await app.call("/who", `Bearer ${token}`, { "x-tenant-id": "t1" });
    const body = ((await res.json()) as { data: Who }).data;
    expect(body.tenant).toBe("t1");
    expect(body.scopes).toEqual(["notes:read"]);
  });

  test("no token: anonymous stays anonymous", async () => {
    const app = await boot({ now: () => 1, sessions: createSessionStore() });
    expect((await app.call("/who")).status).toBe(401);
  });
});

describe("app auth — scopes follow the source", () => {
  test("revoke a key → the next request is 401", async () => {
    let t = 1_000_000;
    const apiKeys = createApiKeyStore();
    const key = await createApiKey(apiKeys, {
      plane: "user",
      name: "ci",
      scopes: ["notes:read"],
      creatorId: "u1",
      creatorScopes: ["notes:read"],
      id: "key_2",
      now: () => t,
    });
    const app = await boot({ now: () => t, sessions: createSessionStore(), apiKeys });
    expect((await app.call("/notes", `Bearer ${key.secret}`)).status).toBe(200);
    revokeApiKey(apiKeys, "key_2", () => t);
    expect((await app.call("/notes", `Bearer ${key.secret}`)).status).toBe(401);
  });

  test("a key revoked in another process stops within 60 s; the cache is not read before that", async () => {
    let t = 1_000_000;
    const apiKeys = createApiKeyStore();
    const key = await createApiKey(apiKeys, {
      plane: "user",
      name: "ci",
      scopes: ["notes:read"],
      creatorId: "u1",
      creatorScopes: ["notes:read"],
      id: "key_3",
      now: () => t,
    });
    let durableRevokedAt: number | null = null;
    let reads = 0;
    apiKeys.reload = () => {
      reads++;
      apiKeys.keys.get("key_3")!.revokedAt = durableRevokedAt;
    };
    const app = await boot({ now: () => t, sessions: createSessionStore(), apiKeys });
    expect((await app.call("/notes", `Bearer ${key.secret}`)).status).toBe(200);
    durableRevokedAt = t; // the other process revokes the row
    t += SCOPE_CACHE_TTL_MS - 1;
    expect((await app.call("/notes", `Bearer ${key.secret}`)).status).toBe(200);
    expect(reads).toBe(1);
    t += 1;
    expect((await app.call("/notes", `Bearer ${key.secret}`)).status).toBe(401);
    expect(reads).toBe(2);
  });

  test("remove a role grant → the next request is 403 (the signal drops the cache)", async () => {
    const t = 1_000_000;
    const roles = createRoleStore();
    upsertRole(roles, { id: "editor", name: "Editor", plane: "user", description: "" });
    setRoleGrants(roles, "editor", ["notes:read"]);
    const sessions = createSessionStore();
    const issued = await issueSessionWithScopes(
      sessions,
      { secret: SECRET, now: () => t },
      { id: "u1", plane: "user", scopes: ["notes:read"] },
    );
    const app = await boot({
      now: () => t,
      sessions,
      scopes: () => [...scopesForRoles(roles, ["editor"], "user")],
    });
    const bearer = `Bearer ${issued.accessToken}`;
    expect((await app.call("/notes", bearer)).status).toBe(200);
    setRoleGrants(roles, "editor", []);
    expect((await app.call("/notes", bearer)).status).toBe(403);
  });

  test("without the signal the cache holds for 60 s, then the source is read again", async () => {
    let t = 1_000_000;
    let held = ["notes:read"];
    let reads = 0;
    const sessions = createSessionStore();
    const issued = await issueSessionWithScopes(
      sessions,
      { secret: SECRET, now: () => t },
      { id: "u1", plane: "user", scopes: ["notes:read"] },
    );
    const app = await boot({
      now: () => t,
      sessions,
      scopes: () => {
        reads++;
        return held;
      },
    });
    const bearer = `Bearer ${issued.accessToken}`;
    expect((await app.call("/notes", bearer)).status).toBe(200);
    expect((await app.call("/notes", bearer)).status).toBe(200);
    expect(reads).toBe(1);
    held = []; // downgraded, and nothing says so
    t += SCOPE_CACHE_TTL_MS - 1;
    expect((await app.call("/notes", bearer)).status).toBe(200);
    t += 1;
    expect((await app.call("/notes", bearer)).status).toBe(403);
    expect(reads).toBe(2);
    // Any change signal drops the cache at once.
    held = ["notes:read"];
    emitAuthChange({ kind: "grant" });
    expect((await app.call("/notes", bearer)).status).toBe(200);
  });

  test("refresh never re-mints a scope the user no longer holds", async () => {
    const t = 1_000_000;
    const sessions = createSessionStore();
    const crypto = { secret: SECRET, now: () => t };
    const issued = await issueSessionWithScopes(sessions, crypto, {
      id: "u1",
      plane: "user",
      scopes: ["notes:read", "notes:write"],
    });
    const rotated = await rotateRefresh(sessions, crypto, issued.refreshToken, {
      liveScopes: async () => ["notes:read", "billing:read"], // lost write, gained billing
    });
    expect(rotated.session.scopes).toEqual(["notes:read"]);
  });

  test("remove a member from a tenant → that tenant's sessions end; other tenants' do not", async () => {
    const t = 1_000_000;
    const tenants = createTenantStore();
    await createTenant(tenants, { name: "Acme", createdBy: "u1", id: "t1" });
    await createTenant(tenants, { name: "Globex", createdBy: "u1", id: "t2" });
    await addMember(tenants, { tenantId: "t1", userId: "u2" });
    await addMember(tenants, { tenantId: "t2", userId: "u2" });
    const sessions = createSessionStore();
    const crypto = { secret: SECRET, now: () => t };
    const inT1 = await issueSessionWithScopes(sessions, crypto, {
      id: "u2",
      plane: "user",
      scopes: [],
      tenantId: "t1",
    });
    const inT2 = await issueSessionWithScopes(sessions, crypto, {
      id: "u2",
      plane: "user",
      scopes: [],
      tenantId: "t2",
    });
    const app = await boot({ now: () => t, sessions, tenants });
    expect((await app.call("/who", `Bearer ${inT1.accessToken}`)).status).toBe(200);
    await removeMember(tenants, "t1", "u2");
    expect((await app.call("/who", `Bearer ${inT1.accessToken}`)).status).toBe(401);
    expect((await app.call("/who", `Bearer ${inT2.accessToken}`)).status).toBe(200);
  });
});

describe("app auth — a plugged mcpOauth is the OAuth binding", () => {
  const now = () => 1_000_000;
  const issuer = "https://api.example.com";
  const server = () => mcpOauth({ issuer, resource: RESOURCE, now });

  const issue = async (grants: AsStoreBundle["grants"]) =>
    (await issueToken(grants, ["notes:read"], null)).token;

  function app(explicit?: AsStoreBundle["grants"]) {
    resetBindings();
    resetFlowSeq();
    on(http.get("/notes").gate(read), flow("notes", { do: () => ({ ok: true }) }));
    return oke({
      name: "app-auth-mcp",
      gate: {
        auth: {
          secret: SECRET,
          scopes: () => ["notes:read"],
          ...(explicit ? { oauthResource: { stores: explicit, resource: RESOURCE } } : {}),
          now,
          http: false,
        },
        policies: [read],
      },
      env: "test",
      startScheduler: false,
    });
  }

  async function status(target: ReturnType<typeof app>, token: string): Promise<number> {
    await target.boot({ env: "test", gates: [read], startScheduler: false });
    stop = () => target.stop();
    const request = new Request("http://localhost/notes", {
      headers: { authorization: `Bearer ${token}` },
    });
    return (await target.fetch(request)).status;
  }

  test("its tokens are accepted with no oauthResource set", async () => {
    const plugin = server();
    const target = app().plug(plugin);
    const { stores } = await plugin.oauthResource!.load();
    expect(await status(target, await issue(stores as AsStoreBundle["grants"]))).toBe(200);
  });

  test("an explicit oauthResource wins over the plugin", async () => {
    const own = createAsStores();
    const plugin = server();
    const target = app(own.grants).plug(plugin);
    const { stores } = await plugin.oauthResource!.load();
    const theirs = await issue(stores as AsStoreBundle["grants"]);
    expect(await status(target, await issue(own.grants))).toBe(200);
    expect((await target.fetch(withToken(theirs))).status).toBe(401);
  });

  test("two installs that name different resources fail with OKE1404", () => {
    const target = app().plug(server());
    target.plug(server()); // The same issuer and resource is one binding.
    expect(() =>
      target.unit("admin").plug(mcpOauth({ issuer, resource: `${RESOURCE}/other` })),
    ).toThrow("OKE1404");
  });
});

const withToken = (token: string) =>
  new Request("http://localhost/notes", { headers: { authorization: `Bearer ${token}` } });
