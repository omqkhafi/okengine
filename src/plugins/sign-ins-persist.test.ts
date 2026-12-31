/**
 * The sign-in plugins keep their data across a restart.
 *
 * Two boots on one database, as `src/kernel/identity-host-persist.test.ts` does
 * it: file-backed PGlite stands in for PostgreSQL.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema, t, table } from "okmodel/pg";

import { resetStores, store } from "../elements/store/declare.ts";
import { oke } from "../kernel/app.ts";
import { resetFlowSeq } from "../kernel/flow.ts";
import { resetBindings } from "../kernel/on.ts";
import { copyEngineTablesTo } from "../tables/test-helpers.ts";
import { passkey } from "./passkey.ts";
import { b64urlEncode } from "./passkey-webauthn.ts";
import {
  buildCeremony,
  generatePasskeyKeypair,
  generateTotpForTest,
} from "./sign-in-test-helpers.ts";
import { twoFactor } from "./two-factor.ts";
import { username } from "./username.ts";

const SECRET = "sign-ins-persist-secret";
const PASSWORD = "CorrectHorse1!";
const appSchema = schema({ tables: [table("notes", { id: t.text().primaryKey() })] });
/** One clock for every boot: a TOTP step is 30 s. */
const NOW_SEC = 1_800_000_000;

let dir = "";
const before = { db: process.env.DATABASE_URL, pglite: process.env.OKE_PGLITE_URL };

function reset(): void {
  resetBindings();
  resetFlowSeq();
  resetStores();
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "oke-sign-ins-persist-"));
  const url = join(dir, "pgdata");
  await copyEngineTablesTo(url, { auth: true });
  process.env.DATABASE_URL = url;
  process.env.OKE_PGLITE_URL = url;
}, 20_000);

afterEach(reset);

afterAll(async () => {
  for (const [key, value] of [
    ["DATABASE_URL", before.db],
    ["OKE_PGLITE_URL", before.pglite],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

async function boot() {
  reset();
  const app = oke({
    name: "sign-ins-persist",
    stores: [store.sql("app", { schema: appSchema })],
    gate: { auth: { secret: SECRET, now: () => NOW_SEC * 1000 } },
    env: "test",
    registry: "ignore",
    startScheduler: false,
  })
    .plug(username())
    .plug(twoFactor())
    .plug(passkey());
  await app.boot({ env: "test", startScheduler: false });
  return app;
}

type App = Awaited<ReturnType<typeof boot>>;

async function stop(app: App): Promise<void> {
  const booted = app.bootResult?.store;
  await app.stop();
  await booted?.close();
}

async function post(app: App, path: string, body: unknown, accessToken?: string) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
  const json = (await response.json()) as { data?: Record<string, unknown> };
  return { status: response.status, data: (json.data ?? {}) as Record<string, string> };
}

const signUp = (app: App, name: string, password = PASSWORD) =>
  post(app, "/auth/sign-up/username", { username: name, password });
const signIn = (app: App, name: string) =>
  post(app, "/auth/sign-in/username", { username: name, password: PASSWORD });

async function registerPasskey(
  app: App,
  accessToken: string,
  credentialId: string,
  keys: Awaited<ReturnType<typeof generatePasskeyKeypair>>,
) {
  const options = (await post(app, "/auth/passkey/register/options", {}, accessToken)).data;
  return post(
    app,
    "/auth/passkey/register",
    {
      credentialId,
      publicKey: keys.publicKeyB64,
      userId: options["userId"],
      challenge: options["challenge"],
      sessionId: options["sessionId"],
      ...(await buildCeremony({
        type: "webauthn.create",
        challenge: options["challenge"]!,
        origin: "http://localhost",
        rpId: "localhost",
        privateKey: keys.privateKey,
        signCount: 0,
      })),
    },
    accessToken,
  );
}

async function usePasskey(
  app: App,
  credentialId: string,
  keys: Awaited<ReturnType<typeof generatePasskeyKeypair>>,
) {
  const options = (await post(app, "/auth/passkey/authenticate/options", {})).data;
  return post(app, "/auth/passkey/authenticate", {
    credentialId,
    challenge: options["challenge"],
    sessionId: options["sessionId"],
    ...(await buildCeremony({
      type: "webauthn.get",
      challenge: options["challenge"]!,
      origin: "http://localhost",
      rpId: "localhost",
      privateKey: keys.privateKey,
      signCount: 1,
    })),
  });
}

const credentialId = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));

describe("sign-in plugins after a restart", () => {
  test("a taken username cannot be signed up again, and its owner still signs in", async () => {
    const first = await boot();
    const victim = await signUp(first, "victim");
    expect(victim.status).toBe(200);
    await stop(first);

    const second = await boot();
    const takeover = await signUp(second, "victim", "AttackerHorse1!");
    expect(takeover.status).not.toBe(200);
    expect(takeover.data["accessToken"]).toBeUndefined();
    const owner = await signIn(second, "victim");
    expect(owner.status).toBe(200);
    expect(owner.data["userId"]).toBe(victim.data["userId"]!);
    await stop(second);
  }, 30_000);

  test("a user with two-factor is still asked for it", async () => {
    const first = await boot();
    const user = await signUp(first, "careful");
    const token = user.data["accessToken"]!;
    const enabled = await post(first, "/auth/two-factor/enable", {}, token);
    expect(enabled.status).toBe(200);
    const code = await generateTotpForTest(enabled.data["secret"]!, NOW_SEC);
    await post(first, "/auth/two-factor/confirm-change", { code }, token);
    await stop(first);

    const second = await boot();
    const signedIn = await signIn(second, "careful");
    expect(signedIn.data["twoFactorRequired"]).toBeTrue();
    expect(signedIn.data["accessToken"]).toBeUndefined();
    await stop(second);
  }, 30_000);

  test("a passkey still works, and its id cannot be registered by another user", async () => {
    const first = await boot();
    const owner = await signUp(first, "keyholder");
    const keys = await generatePasskeyKeypair();
    const id = credentialId();
    expect((await registerPasskey(first, owner.data["accessToken"]!, id, keys)).status).toBe(200);
    await stop(first);

    const second = await boot();
    const other = await signUp(second, "other");
    const otherKeys = await generatePasskeyKeypair();
    const stolen = await registerPasskey(second, other.data["accessToken"]!, id, otherKeys);
    expect(stolen.status).not.toBe(200);
    const used = await usePasskey(second, id, keys);
    expect(used.status).toBe(200);
    expect(used.data["userId"]).toBe(owner.data["userId"]!);
    await stop(second);
  }, 30_000);
});
