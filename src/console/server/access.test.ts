/**
 * Console Access projection — planes, attenuation, blast radius, provenance.
 */

import { describe, expect, test } from "bun:test";
import {
  ACCESS_TTL_MS,
  createApiKeyStore,
  createOperatorStore,
  createSessionStore,
} from "../../auth/index.ts";
import { createIdentityStore } from "../../auth/identity.ts";
import { createLiveScopes } from "../../auth/live-scopes.ts";
import { resolveTenantAuth } from "../../auth/tenant-config.ts";
import { addMember, createTenant, createTenantStore } from "../../auth/tenants.ts";
import { roles as teamRoles } from "../../auth/team-roles.ts";
import type { Manifest } from "../../manifest/types.ts";
import type { WideEvent } from "../../runs/types.ts";
import {
  accessCreateKey,
  accessRevokeKey,
  accessUpdateKey,
  effectivePermissions,
  expandAccessCeiling,
  isKeyUnused90d,
  KEY_UNUSED_MS,
  keyBlastRadius,
  keyHolder,
  keyMakerScopes,
  projectAccessPanel,
  residualAccessNote,
} from "./access.ts";
import { OkeError } from "../../kernel/errors.ts";
import { createDirectory, directoryRoleMembers, directoryUsers } from "./directory.ts";

const MANIFEST: Manifest = {
  oke: "1.0",
  app: "access-console-test",
  flows: {
    "bookings.create": {
      plane: "user",
      gates: ["member", "booking:create"],
    },
    "console.store.query": {
      plane: "operator",
      gates: [],
    },
  },
  gates: {
    member: { kind: "policy" },
    "booking:create": { kind: "policy", scopes: ["booking:create"] },
  },
};

const staleKey = (now: number) => ({
  id: "key_stale",
  plane: "user" as const,
  hash: "x",
  name: "Stale",
  scopes: ["member"],
  expiresAt: null,
  rateLimit: null,
  ipAllowlist: [],
  creatorId: "u_ann",
  creatorScopes: ["member"],
  createdAt: now - KEY_UNUSED_MS - 1,
  lastUsedAt: null,
  revokedAt: null,
});

/** An app with a tenant `acme`: Ann is a viewer there, Bo its owner, Cy is suspended. */
async function tenantApp(options: { required?: boolean } = {}) {
  const identities = createIdentityStore();
  for (const [id, name, status] of [
    ["u_ann", "Ann", "active"],
    ["u_bo", "Bo", "active"],
    ["u_cy", "Cy", "suspended"],
  ] as const) {
    await identities.createUser({
      id,
      email: `${name.toLowerCase()}@acme.test`,
      name,
      emailVerified: true,
      status,
      createdAt: 1,
      updatedAt: 1,
      extra: {},
    });
  }
  const declared = teamRoles({ owner: ["notes:write"], viewer: ["notes:read"] });
  const tenants = createTenantStore();
  tenants.roles = declared;
  await createTenant(tenants, { id: "t_acme", name: "Acme", createdBy: "u_bo" });
  await addMember(tenants, { tenantId: "t_acme", userId: "u_ann", role: "viewer" });
  return createDirectory({
    identities,
    liveScopes: createLiveScopes(({ userId }) => (userId === "u_ann" ? ["member"] : [])),
    tenant: resolveTenantAuth({
      roles: declared,
      ...(options.required ? { required: true } : {}),
    }),
    tenantStore: tenants,
  });
}

describe("projectAccessPanel", () => {
  test("planes stay separate; grantable uses attenuation; hygiene surfaces", async () => {
    const operators = createOperatorStore();
    operators.operators.set("op_never", {
      id: "op_never",
      email: "never@example.com",
      name: "Never",
      status: "invited",
      mfaEnabled: false,
      invitedBy: null,
      lastSeenAt: null,
    });
    const now = () => 1_700_000_000_000;
    const apiKeys = createApiKeyStore();
    apiKeys.keys.set("key_stale", staleKey(now()));

    const projection = projectAccessPanel({
      manifest: MANIFEST,
      apiKeys,
      operators,
      directory: await tenantApp(),
      accessTtlMs: ACCESS_TTL_MS,
      now,
    });

    expect(projection.signIn).toBe(true);
    expect(projection.tenancy).toBe("optional");
    expect(projection.userPlane.operators).toBeUndefined();
    expect(projection.operatorPlane.roles).toBeUndefined();
    expect(projection.userPlane.roles?.map((r) => r.name)).toEqual(["owner", "viewer"]);
    // Cross-plane scopes absent from grantable lists.
    expect(projection.operatorPlane.grantableScopes.every((s) => s.startsWith("console:"))).toBe(
      true,
    );
    expect(projection.userPlane.grantableScopes.every((s) => !s.startsWith("console:"))).toBe(true);
    expect(projection.hygiene.unusedKeys.map((k) => k.id)).toEqual(["key_stale"]);
    expect(projection.userPlane.keys[0]).toMatchObject({ creatorId: "u_ann", tenantId: null });
    expect(projection.hygiene.neverSignedInOperators.map((o) => o.id)).toEqual(["op_never"]);
  });

  test("an app with no sign-in has no users and no roles", () => {
    const projection = projectAccessPanel({
      manifest: MANIFEST,
      apiKeys: createApiKeyStore(),
      operators: createOperatorStore(),
      directory: null,
    });
    expect(projection.signIn).toBe(false);
    expect(projection.userPlane.roles).toEqual([]);
  });
});

describe("the app's users and roles", () => {
  test("users are found by email, name or id, one page at a time", async () => {
    const directory = await tenantApp();
    const first = await directoryUsers(directory, { limit: 2 });
    expect(first.users.map((u) => u.id)).toEqual(["u_ann", "u_bo"]);
    const second = await directoryUsers(directory, { limit: 2, after: first.next! });
    expect(second.users.map((u) => u.id)).toEqual(["u_cy"]);
    expect(second.next).toBeNull();
    expect(second.users[0]?.status).toBe("disabled");
    for (const search of ["ANN@acme", "Ann", "u_ann"]) {
      expect((await directoryUsers(directory, { search })).users.map((u) => u.id)).toEqual([
        "u_ann",
      ]);
    }
    expect((await directoryUsers(directory, { search: "%" })).users).toEqual([]);
  });

  test("a member holds their session scopes and the role's, and roles count members", async () => {
    const directory = await tenantApp();
    const [ann] = (await directoryUsers(directory, { search: "u_ann" })).users;
    expect(ann?.scopes).toEqual(["member"]);
    expect(ann?.tenants).toEqual([
      { id: "t_acme", name: "Acme", role: "viewer", scopes: ["member", "notes:read"] },
    ]);
    expect((await directoryRoleMembers(directory, {})).tenants).toEqual([
      {
        id: "t_acme",
        name: "Acme",
        roles: [
          { role: "owner", members: 1 },
          { role: "viewer", members: 1 },
        ],
      },
    ]);
  });

  test("effective permissions say which role granted which scope", async () => {
    const result = await effectivePermissions({
      kind: "user",
      id: "u_ann",
      tenantId: "t_acme",
      apiKeys: createApiKeyStore(),
      operators: createOperatorStore(),
      directory: await tenantApp(),
    });
    expect(result?.scopes).toEqual([
      { scope: "member", sources: [{ kind: "direct", id: "u_ann", name: "Ann" }] },
      { scope: "notes:read", sources: [{ kind: "role", id: "viewer", name: "viewer" }] },
    ]);
  });
});

describe("who a user key is for", () => {
  test("a real, active user in a tenant they are a member of", async () => {
    const directory = await tenantApp();
    await expect(keyHolder(null, "u_ann", undefined)).rejects.toThrow(/no sign-in/);
    await expect(keyHolder(directory, undefined, "t_acme")).rejects.toThrow(/creatorUserId/);
    await expect(keyHolder(directory, "ghost", "t_acme")).rejects.toThrow(/unknown user/);
    await expect(keyHolder(directory, "u_cy", "t_acme")).rejects.toThrow(/disabled/);
    await expect(keyHolder(directory, "u_ann", undefined)).rejects.toThrow(/tenantId is required/);
    await expect(keyHolder(directory, "u_ann", "t_other")).rejects.toThrow(/not a member/);
    expect(await keyHolder(directory, "u_ann", "t_acme")).toEqual({
      userId: "u_ann",
      tenantId: "t_acme",
      session: ["member"],
      all: ["member", "notes:read"],
    });
  });

  test("it holds at most what the role gives, and stores the session's own scopes", async () => {
    const directory = await tenantApp();
    const holder = await keyHolder(directory, "u_ann", "t_acme");
    const store = createApiKeyStore();
    const input = {
      plane: "user" as const,
      name: "ci",
      creatorId: holder.userId,
      creatorScopes: holder.session,
      ceiling: holder.all,
      tenantId: holder.tenantId,
      catalog: ["notes:write"],
    };
    await expect(accessCreateKey(store, { ...input, scopes: ["notes:write"] })).rejects.toThrow(
      /OKE1403/,
    );
    const made = await accessCreateKey(store, { ...input, scopes: ["notes:read"] });
    expect(made.row).toMatchObject({ tenantId: "t_acme", creatorScopes: ["member"] });
  });

  test("a change needs a maker who is still real and active", async () => {
    const directory = await tenantApp();
    await expect(keyMakerScopes(directory, { creatorId: "ghost" })).rejects.toThrow(/unknown/);
    await expect(keyMakerScopes(directory, { creatorId: "u_cy" })).rejects.toThrow(/disabled/);
    expect(await keyMakerScopes(directory, { creatorId: "u_ann", tenantId: "t_acme" })).toEqual([
      "member",
      "notes:read",
    ]);
    // A key kept after its maker left the tenant gains nothing.
    expect(await keyMakerScopes(directory, { creatorId: "u_ann", tenantId: "gone" })).toEqual([]);
  });
});

describe("keyBlastRadius", () => {
  test("queries Runs for volume, last-used, source addresses; TTL from config", () => {
    const apiKeys = createApiKeyStore();
    apiKeys.keys.set("key_demo", {
      id: "key_demo",
      plane: "user",
      hash: "h",
      name: "Demo",
      scopes: ["member"],
      expiresAt: null,
      rateLimit: null,
      ipAllowlist: [],
      creatorId: "u",
      creatorScopes: ["member"],
      createdAt: 0,
      lastUsedAt: null,
      revokedAt: null,
    });
    const runs: WideEvent[] = [
      {
        id: "r1",
        flow: "bookings.create",
        trigger: "http",
        plane: "user",
        principal: "u",
        gates: [],
        cache: "none",
        effects: [],
        logs: [],
        durationMs: 10,
        startedAt: 100,
        endedAt: 110,
        dimensions: { api_key: "key_demo", ip: "203.0.113.10" },
      },
      {
        id: "r2",
        flow: "bookings.create",
        trigger: "http",
        plane: "user",
        principal: "u",
        gates: [],
        cache: "none",
        effects: [],
        logs: [],
        durationMs: 10,
        startedAt: 200,
        endedAt: 210,
        dimensions: { api_key: "key_demo", source_ip: "198.51.100.7" },
      },
    ];
    const ttl = 7 * 60 * 1000;
    const blast = keyBlastRadius({
      keyId: "key_demo",
      apiKeys,
      runs,
      accessTtlMs: ttl,
    });
    expect(blast.callVolume).toBe(2);
    expect(blast.lastUsedAt).toBe(200);
    expect(blast.sourceAddresses).toEqual(["198.51.100.7", "203.0.113.10"]);
    expect(blast.accessTtlMs).toBe(ttl);
    // The TTL is a user's sign-in: it says nothing about when a key stops working.
    expect(blast.residualAccessNote).toBe(residualAccessNote());
    expect(blast.residualAccessNote).not.toContain("minute");
  });
});

describe("accessCreateKey / revoke", () => {
  test("create attenuates; revoke is irreversible", async () => {
    const store = createApiKeyStore();
    const created = await accessCreateKey(store, {
      plane: "user",
      name: "k",
      scopes: ["member"],
      creatorId: "user_demo",
      creatorScopes: ["member"],
      catalog: ["member", "booking:create", "console:store.sql:read"],
      now: () => 1,
    });
    expect(created.secret.startsWith("oke_")).toBe(true);
    expect(created.row.scopes).toEqual(["member"]);

    await expect(
      accessCreateKey(store, {
        plane: "user",
        name: "wide",
        scopes: ["booking:create"],
        creatorId: "user_demo",
        creatorScopes: ["member"],
        catalog: ["member", "booking:create"],
      }),
    ).rejects.toThrow();

    await expect(
      accessCreateKey(store, {
        plane: "operator",
        name: "bad",
        scopes: ["booking:create"],
        creatorId: "op1",
        creatorScopes: ["console:*"],
        catalog: ["member", "booking:create", "console:store.sql:read"],
      }),
    ).rejects.toThrow();

    const sessions = createSessionStore();
    const revoked = await accessRevokeKey({
      apiKeys: store,
      sessions,
      keyId: created.row.id,
      now: () => 2,
    });
    expect(revoked?.revokedAt).toBe(2);
  });
});

describe("helpers", () => {
  test("expandAccessCeiling expands console:* to console catalog only", () => {
    const held = expandAccessCeiling(["console:*"], ["console:store.sql:read", "booking:create"]);
    expect(held.has("console:store.sql:read")).toBe(true);
    expect(held.has("booking:create")).toBe(false);
  });

  test("isKeyUnused90d", () => {
    const now = () => 1_000_000 + KEY_UNUSED_MS;
    expect(isKeyUnused90d({ createdAt: 1_000_000, lastUsedAt: null, revokedAt: null }, now)).toBe(
      true,
    );
    expect(
      isKeyUnused90d(
        {
          createdAt: now() - 1,
          lastUsedAt: now() - 1,
          revokedAt: null,
        },
        now,
      ),
    ).toBe(false);
  });

  test("the note on a key says what a revoke does, not the life of a user's token", () => {
    expect(residualAccessNote()).toBe(
      "A revoke refuses new calls at once. A call already running finishes, and an open stream ends within 60 seconds.",
    );
  });
});

describe("delegation rule: nobody grants what they do not hold (OKE1403)", () => {
  const CATALOG = ["member", "booking:create", "console:store.sql:read", "console:vault:read"];

  /** The typed refusal of a call, sync or async. */
  async function refused(run: () => unknown): Promise<OkeError> {
    try {
      await run();
    } catch (err) {
      if (err instanceof OkeError) return err;
      throw err;
    }
    throw new Error("expected a refusal");
  }

  test("Console API key creation", async () => {
    const err = await refused(() =>
      accessCreateKey(createApiKeyStore(), {
        plane: "user",
        name: "wide",
        scopes: ["member", "booking:create"],
        creatorId: "user_demo",
        creatorScopes: ["member"],
        catalog: CATALOG,
      }),
    );
    expect(err.code).toBe(1403);
    expect(err.message).toContain("booking:create");
    expect(err.message).not.toMatch(/member,/);
  });

  test("Console API key edit: an operator key gains only what the editor holds", async () => {
    const store = createApiKeyStore();
    const created = await accessCreateKey(store, {
      plane: "operator",
      name: "ops",
      scopes: ["console:store.sql:read"],
      creatorId: "op1",
      creatorScopes: ["console:*"],
      catalog: CATALOG,
    });
    const err = await refused(() =>
      accessUpdateKey(store, {
        keyId: created.row.id,
        scopes: ["console:store.sql:read", "console:vault:read"],
        actorScopes: ["console:store.sql:read"],
        catalog: CATALOG,
      }),
    );
    expect(err.code).toBe(1403);
    expect(store.keys.get(created.row.id)?.scopes).toEqual(["console:store.sql:read"]);

    const ok = await accessUpdateKey(store, {
      keyId: created.row.id,
      scopes: ["console:store.sql:read", "console:vault:read"],
      actorScopes: ["console:*"],
      catalog: CATALOG,
    });
    expect(ok?.scopes).toContain("console:vault:read");
  });
});
