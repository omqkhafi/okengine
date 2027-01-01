/**
 * The Console shows what the app has: its users and its roles, and nothing it
 * made up.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bindHostApiKeySql } from "../../auth/api-key-sql.ts";
import { createApiKey, createApiKeyStore, rotateApiKey } from "../../auth/api-keys.ts";
import { createUserWithPassword, type IdentityStore } from "../../auth/identity.ts";
import { attachHostToConsole, type AttachedHost } from "../../cli/attach-host-console.ts";
import { resetFlowSeq } from "../../kernel/flow.ts";
import type { OkeApp } from "../../kernel/app.ts";
import { resetBindings } from "../../kernel/on.ts";
import type { Manifest } from "../../manifest/types.ts";
import { pgliteWithEngineTables } from "../../tables/test-helpers.ts";
import { addMember, createTenant } from "../../auth/tenants.ts";
import { accessUpdateKey } from "./access.ts";
import { startConsoleApp } from "./serve.ts";

const OKE = resolve(import.meta.dir, "../../index.ts");
const AUTH = resolve(import.meta.dir, "../../auth/index.ts");

/** The made-up people, roles and invitation the Console shipped with. */
const INVENTED = ["demo@example.com", "admin@example.com", "user_demo", "expired@example.com"];

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  resetBindings();
  resetFlowSeq();
});

/** An app with a real sign-in, and a `POST /write` that needs `notes:write`. */
async function hostWithConsole(
  name: string,
  kind: "plain" | "tenants" | "header-tenants" | "none" = "plain",
) {
  resetBindings();
  resetFlowSeq();
  const cwd = await mkdtemp(join(tmpdir(), "oke-real-people-"));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const entry = join(cwd, "app.ts");
  await writeFile(
    entry,
    `
import { oke, on, flow, http, gate } from ${JSON.stringify(OKE)};
import { createApiKeyStore, createIdentityStore, roles } from ${JSON.stringify(AUTH)};
export const identities = createIdentityStore();
export const apiKeys = createApiKeyStore();
const write = gate.scope("notes:write");
export const save = on(
  http.post("/write").gate(write),
  flow("notes.write", { do: (_, fx) => ({ ok: true, tenant: fx.tenant.id }) }),
);
export const app = oke({
  name: ${JSON.stringify(name)},
  gate: {
    ${
      kind === "none"
        ? ""
        : `auth: { secret: "real-people-pepper", identities, apiKeyStore: apiKeys, http: false${
            kind === "tenants" || kind === "header-tenants"
              ? `, tenant: { ${kind === "header-tenants" ? `source: "header", required: true, ` : ""}roles: roles({ owner: ["notes:write"], viewer: [] }) }`
              : ""
          } },`
    }
    policies: [write],
  },
}).adopt({ save });
`,
  );
  const manifest: Manifest = {
    oke: "1.0",
    app: name,
    flows: { "notes.write": { plane: "user", gates: ["notes:write"] } },
    gates: { "notes:write": { kind: "policy", scopes: ["notes:write"] } },
  };
  const handle = await startConsoleApp({
    cwd,
    secret: "test-secret-real-people",
    silentClaim: true,
    production: true,
    manifest,
  });
  cleanup.push(() => handle.app.stop());
  const attached = (await attachHostToConsole({ entry, cwd, state: handle.state })) as AttachedHost;
  cleanup.push(() => attached.stop());
  const mod = (await import(pathToFileURL(entry).href)) as {
    app: OkeApp;
    identities: IdentityStore;
  };

  const claimed = await handle.app.fetch(
    new Request("http://console.test/console/setup/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claimCode: handle.state.claim.code,
        email: "ops@operator.test",
        name: "Ops",
        password: "Password1234!",
      }),
    }),
  );
  const { data } = (await claimed.json()) as { data: { accessToken: string } };
  const console_ = async <T>(path: string, body?: unknown, method = "POST"): Promise<T> => {
    const response = await handle.app.fetch(
      new Request(`http://console.test${path}`, {
        ...(body === undefined ? {} : { method, body: JSON.stringify(body) }),
        headers: {
          authorization: `Bearer ${data.accessToken}`,
          "content-type": "application/json",
        },
      }),
    );
    return (await response.json()) as T;
  };
  return { handle, host: mod.app, identities: mod.identities, console: console_ };
}

async function ann(identities: IdentityStore) {
  return createUserWithPassword(identities, {
    id: "u_ann",
    email: "ann@acme.test",
    name: "Ann",
    password: "Password1234!",
  });
}

describe("the Console shows only what the app has", () => {
  test("the Access page lists the app's users, and no made-up role or invitation", async () => {
    const booted = await hostWithConsole("real-people");
    await ann(booted.identities);
    const { data } = await booted.console<{
      data: { userPlane: { roles: { id: string }[] } };
    }>("/console/access");
    const listed = await booted.console<{ data: { users: { email: string }[] } }>(
      "/console/flows/identities",
      {},
      "QUERY",
    );
    expect(listed.data.users.map((row) => row.email)).toEqual(["ann@acme.test"]);
    expect(data.userPlane.roles).toEqual([]);
    const page = JSON.stringify(data);
    for (const invented of INVENTED) expect(page).not.toContain(invented);
  });

  test("an app named keel gets nothing built in", async () => {
    const booted = await hostWithConsole("keel");
    const { data } = await booted.console<{ data: unknown }>("/console/access");
    const page = JSON.stringify(data);
    for (const invented of [...INVENTED, "members:write", "webhooks:create"]) {
      expect(page).not.toContain(invented);
    }
  });

  test("a key for a person who does not exist is refused", async () => {
    const booted = await hostWithConsole("real-people");
    const made = await booted.console<{ data?: { secret?: string } }>("/console/access/keys", {
      plane: "user",
      name: "ghost",
      scopes: ["notes:write"],
      creatorUserId: "user_demo",
    });
    expect(made.data?.secret).toBeUndefined();
    expect([...booted.host.apiKeys!.keys.values()]).toEqual([]);
  });

  test("call as offers the app's users only", async () => {
    const booted = await hostWithConsole("real-people");
    await ann(booted.identities);
    const { data } = await booted.console<{ data: unknown }>(
      "/console/flows/identities",
      {},
      "QUERY",
    );
    expect(JSON.stringify(data)).toContain("ann@acme.test");
    for (const invented of INVENTED) expect(JSON.stringify(data)).not.toContain(invented);
  });
});

/** Ann is a viewer and Bo the owner of the tenant Acme. */
async function acme(kind: "tenants" | "header-tenants" = "tenants") {
  const booted = await hostWithConsole("real-people", kind);
  await ann(booted.identities);
  await createUserWithPassword(booted.identities, {
    id: "u_bo",
    email: "bo@acme.test",
    name: "Bo",
    password: "Password1234!",
  });
  const tenants = booted.host.gateAuth!.tenantStore!;
  await createTenant(tenants, { id: "t_acme", name: "Acme", createdBy: "u_bo" });
  await addMember(tenants, { tenantId: "t_acme", userId: "u_ann", role: "viewer" });
  return booted;
}

type Made = { data?: { secret?: string } };
type Called = {
  data?: { ok: boolean; status?: number; failure?: { code: string } };
  error?: { code: string; data?: { reason?: string } };
};

describe("a user key and a call as a user are a real user's", () => {
  test("a disabled user is refused both", async () => {
    const booted = await hostWithConsole("real-people");
    await booted.identities.createUser({
      id: "u_ann",
      email: "ann@acme.test",
      name: "Ann",
      emailVerified: true,
      status: "suspended",
      createdAt: 1,
      updatedAt: 1,
      extra: {},
    });
    const made = await booted.console<Made>("/console/access/keys", {
      plane: "user",
      name: "off",
      scopes: ["notes:write"],
      creatorUserId: "u_ann",
    });
    expect(made.data?.secret).toBeUndefined();
    const called = await booted.console<Called>("/console/flows/invoke", {
      flowId: "notes.write",
      body: {},
      asUserId: "u_ann",
    });
    expect(called.error).toMatchObject({ code: "InvokeDenied" });
    expect(JSON.stringify(called.error)).toContain("identity not found or disabled");
  });

  test("a member's key holds at most what their role gives, and works on the app", async () => {
    const booted = await acme();
    const key = (creatorUserId: string, tenantId?: string) =>
      booted.console<Made>("/console/access/keys", {
        plane: "user",
        name: "ci",
        scopes: ["notes:write"],
        creatorUserId,
        ...(tenantId ? { tenantId } : {}),
      });
    expect((await key("u_bo")).data?.secret).toBeUndefined();
    expect((await key("u_ann", "t_acme")).data?.secret).toBeUndefined();
    const secret = (await key("u_bo", "t_acme")).data!.secret!;
    const response = await booted.host.fetch(
      new Request("http://app.test/write", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      }),
    );
    expect(response.status).toBe(200);
  });

  test("call as a user runs with their scopes in the tenant they act in", async () => {
    const booted = await acme();
    const as = (asUserId: string) =>
      booted.console<Called>("/console/flows/invoke", {
        flowId: "notes.write",
        body: {},
        asUserId,
        asTenantId: "t_acme",
      });
    expect((await as("u_bo")).data?.status).toBe(200);
    expect((await as("u_ann")).data?.status).toBe(403);
  });

  test("call as a user keeps their tenant when the app reads it from a header", async () => {
    const booted = await acme("header-tenants");
    const called = await booted.console<Called>("/console/flows/invoke", {
      flowId: "notes.write",
      body: {},
      asUserId: "u_bo",
      asTenantId: "t_acme",
    });
    expect(called.data?.status).toBe(200);
    expect(JSON.stringify(called.data)).toContain('"tenant":"t_acme"');
    // Ann's role there gives no write, the same as over HTTP.
    const viewer = await booted.console<Called>("/console/flows/invoke", {
      flowId: "notes.write",
      body: {},
      asUserId: "u_ann",
      asTenantId: "t_acme",
    });
    expect(viewer.data?.status).toBe(403);
  });

  test("an app with no sign-in has no users; calling through a Gate still works", async () => {
    const booted = await hostWithConsole("real-people", "none");
    const access = await booted.console<{
      data: { signIn: boolean; userPlane: { roles: unknown[] } };
    }>("/console/access");
    expect(access.data.signIn).toBe(false);
    expect(access.data.userPlane.roles).toEqual([]);
    const listed = await booted.console<{ data: { users: unknown[] } }>(
      "/console/flows/identities",
      {},
      "QUERY",
    );
    expect(listed.data.users).toEqual([]);
    const called = await booted.console<Called>("/console/flows/invoke", {
      flowId: "notes.write",
      body: {},
      asGate: "notes:write",
    });
    expect(called.data?.status).toBe(200);
  });
});

describe("a Console key change writes only what was changed", () => {
  test("renaming from an older copy keeps another instance's rotation", async () => {
    const database = await pgliteWithEngineTables({ auth: true });
    cleanup.push(() => database.close());
    const first = createApiKeyStore({ pepper: "p" });
    await bindHostApiKeySql(database.conn, first);
    const made = await createApiKey(first, {
      plane: "user",
      name: "ci",
      scopes: ["notes:write"],
      creatorId: "u_ann",
      creatorScopes: ["notes:write"],
    });
    const second = createApiKeyStore({ pepper: "p" });
    await bindHostApiKeySql(database.conn, second);
    const rotated = await rotateApiKey(first, made.row.id);

    await accessUpdateKey(second, { keyId: made.row.id, name: "renamed" });
    await Bun.sleep(50);

    const third = createApiKeyStore({ pepper: "p" });
    await bindHostApiKeySql(database.conn, third);
    const row = third.keys.get(made.row.id)!;
    expect(row.name).toBe("renamed");
    expect(row.hash).toBe(rotated!.row.hash);
  });
});
