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
import { otp } from "../plugins/otp.ts";
import { passkey } from "../plugins/passkey.ts";
import { b64urlEncode } from "../plugins/passkey-webauthn.ts";
import {
  buildCeremony,
  generatePasskeyKeypair,
  generateTotpForTest,
} from "../plugins/sign-in-test-helpers.ts";
import { twoFactor } from "../plugins/two-factor.ts";
import { username } from "../plugins/username.ts";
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
  })
    .plug(magicLink({ exposeDevToken: true, now: () => now }))
    .plug(username())
    .plug(otp({ mode: "app", channels: ["sms"], exposeDevOtp: true }))
    .plug(passkey())
    .plug(twoFactor());
  await app.boot({
    env: "dev",
    docker: false,
    startScheduler: false,
    config: {
      db: { driver: "bun" },
      drivers: {
        channel: { email: { dev: "console" }, sms: { dev: "console" } },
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

async function post(app: App, path: string, body: unknown, accessToken?: string) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // A new IP each time: the rate limits are not under test here.
        "x-forwarded-for": `198.51.100.${++caller % 250}`,
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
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

const signUpName = (app: App, name: string) =>
  post(app, "/auth/sign-up/username", { username: name, password: PASSWORD });
const signInName = (app: App, name: string) =>
  post(app, "/auth/sign-in/username", { username: name, password: PASSWORD });

async function phoneSignIn(app: App, phone: string) {
  const asked = await post(app, "/auth/otp/request", { phone });
  return post(app, "/auth/otp/verify", { phone, otp: asked.data["devOtp"] });
}

/** A new TOTP step, so a code that was used is not asked for again. */
const nextStep = () => {
  now += 30_000;
};
const totp = (secret: string) => generateTotpForTest(secret, Math.floor(now / 1000));

/** A user with a username and TOTP on. */
async function careful(app: App, name: string) {
  const user = await signUpName(app, name);
  const token = user.data["accessToken"]!;
  const enabled = await post(app, "/auth/two-factor/enable", {}, token);
  const secret = enabled.data["secret"]!;
  const recovery = enabled.data["recoveryCodes"] as unknown as string[];
  const confirmed = await post(
    app,
    "/auth/two-factor/confirm-change",
    { code: await totp(secret) },
    token,
  );
  expect(confirmed.status).toBe(200);
  nextStep();
  return { token, secret, recovery, userId: user.data["userId"]! };
}

type Keys = Awaited<ReturnType<typeof generatePasskeyKeypair>>;

/** One ceremony, ready to send. */
async function ceremony(
  app: App,
  path: string,
  type: "webauthn.create" | "webauthn.get",
  keys: Keys,
  signCount: number,
  accessToken?: string,
) {
  const options = (await post(app, path, {}, accessToken)).data;
  return {
    challenge: options["challenge"]!,
    sessionId: options["sessionId"]!,
    userId: options["userId"],
    ...(await buildCeremony({
      type,
      challenge: options["challenge"]!,
      origin: "http://localhost",
      rpId: "localhost",
      privateKey: keys.privateKey,
      signCount,
    })),
  };
}

async function registerPasskey(app: App, name: string) {
  const user = await signUpName(app, name);
  const token = user.data["accessToken"]!;
  const keys = await generatePasskeyKeypair();
  const credentialId = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const made = await ceremony(
    app,
    "/auth/passkey/register/options",
    "webauthn.create",
    keys,
    0,
    token,
  );
  const registered = await post(
    app,
    "/auth/passkey/register",
    { ...made, credentialId, publicKey: keys.publicKeyB64 },
    token,
  );
  expect(registered.status).toBe(200);
  return { keys, credentialId, userId: user.data["userId"]! };
}

const assertion = async (
  app: App,
  held: { keys: Keys; credentialId: string },
  signCount: number,
) => ({
  ...(await ceremony(
    app,
    "/auth/passkey/authenticate/options",
    "webauthn.get",
    held.keys,
    signCount,
  )),
  credentialId: held.credentialId,
});

const oneWins = (both: ReadonlyArray<{ status: number }>) => {
  expect(both.filter((r) => r.status === 200)).toHaveLength(1);
  expect(both.find((r) => r.status !== 200)!.status).toBeLessThan(500);
};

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

  test("a proven email drops the password of an unverified account, as oke_app", async () => {
    const app = await boot("sign-ins-reclaim");
    const planted = await signUp(app, "reclaim@example.com");
    const asked = await post(app, "/auth/magic-link/request", { email: "reclaim@example.com" });
    const proven = await post(app, "/auth/magic-link/verify", { token: asked.data["devToken"] });
    expect(proven.status).toBe(200);
    expect(proven.data["userId"]).toBe(planted.userId);
    const again = await post(app, "/auth/sign-in/email", {
      email: "reclaim@example.com",
      password: PASSWORD,
    });
    expect(again.status).not.toBe(200);
    await stop(app);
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

  test("a restart keeps usernames, phones, passkeys and second factors", async () => {
    const first = await boot("plugins-restart");
    const named = await signUpName(first, "victim");
    const phone = await phoneSignIn(first, "+966500000001");
    expect(phone.status).toBe(200);
    const held = await registerPasskey(first, "keys");
    await careful(first, "careful");
    await stop(first);

    const second = await boot("plugins-restart");
    const takeover = await post(second, "/auth/sign-up/username", {
      username: "victim",
      password: "AttackerHorse1!",
    });
    expect(takeover.status).not.toBe(200);
    expect((await signInName(second, "victim")).data["userId"]).toBe(named.data["userId"]!);
    now += WINDOW_MS;
    expect((await phoneSignIn(second, "+966500000001")).data["userId"]).toBe(phone.data["userId"]!);
    const used = await post(second, "/auth/passkey/authenticate", await assertion(second, held, 1));
    expect(used.data["userId"]).toBe(held.userId);
    expect((await signInName(second, "careful")).data["twoFactorRequired"]).toBeTrue();
    await stop(second);
  }, 30_000);

  test("what one instance keeps, the other sees", async () => {
    const a = await boot("plugins-two");
    const b = await boot("plugins-two");
    const phone = await phoneSignIn(a, "+966500000002");
    now += WINDOW_MS;
    expect((await phoneSignIn(b, "+966500000002")).data["userId"]).toBe(phone.data["userId"]!);
    const held = await registerPasskey(a, "keys-two");
    const used = await post(b, "/auth/passkey/authenticate", await assertion(b, held, 1));
    expect(used.data["userId"]).toBe(held.userId);
    await careful(a, "careful-two");
    expect((await signInName(b, "careful-two")).data["twoFactorRequired"]).toBeTrue();
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one name signed up on both at once makes one user", async () => {
    const a = await boot("plugins-name");
    const b = await boot("plugins-name");
    const both = await Promise.all([a, b].map((app) => signUpName(app, "same-name")));
    oneWins(both);
    const signedIn = await signInName(a, "same-name");
    expect(signedIn.data["userId"]).toBe(both.find((r) => r.status === 200)!.data["userId"]!);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one TOTP code and one recovery code, used on both at once, work once", async () => {
    const a = await boot("plugins-codes");
    const b = await boot("plugins-codes");
    const user = await careful(a, "codes");
    for (const code of [await totp(user.secret), user.recovery[0]!]) {
      oneWins(
        await Promise.all(
          [a, b].map((app) => post(app, "/auth/two-factor/step-up", { code }, user.token)),
        ),
      );
    }
    nextStep();
    const { data } = await signInName(a, "codes");
    const challenge = { challengeId: data["challengeId"], code: await totp(user.secret) };
    oneWins(
      await Promise.all([a, b].map((app) => post(app, "/auth/two-factor/verify", challenge))),
    );
    await stop(a);
    await stop(b);
  }, 30_000);

  test("wrong codes are counted across instances: the fifth ends the challenge", async () => {
    const a = await boot("plugins-guess");
    const b = await boot("plugins-guess");
    const user = await careful(a, "guess");
    const { data } = await signInName(a, "guess");
    const guess = (app: App, code: string) =>
      post(app, "/auth/two-factor/verify", { challengeId: data["challengeId"], code });
    for (let i = 0; i < 5; i++) expect((await guess(i % 2 ? a : b, "000000")).status).not.toBe(200);
    expect((await guess(b, await totp(user.secret))).status).not.toBe(200);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("twenty wrong codes across challenges and instances refuse the right one for an hour", async () => {
    const a = await boot("plugins-guess-user");
    const b = await boot("plugins-guess-user");
    const user = await careful(a, "guess-user");
    const challenge = async () =>
      (await signInName(a, "guess-user")).data["challengeId"] as string;
    const send = (app: App, challengeId: string, code: string) =>
      post(app, "/auth/two-factor/verify", { challengeId, code });
    let id = "";
    for (let i = 0; i < 20; i++) {
      if (i % 5 === 0) id = await challenge();
      expect((await send(i % 2 ? a : b, id, "000000")).status).not.toBe(200);
    }
    expect((await send(b, await challenge(), await totp(user.secret))).status).not.toBe(200);
    now += 3_600_000;
    expect((await send(b, await challenge(), await totp(user.secret))).status).toBe(200);
    await stop(a);
    await stop(b);
  }, 30_000);

  test("one passkey assertion, and one counter value, work once", async () => {
    const a = await boot("plugins-passkey");
    const b = await boot("plugins-passkey");
    const held = await registerPasskey(a, "assert");
    const sent = await assertion(a, held, 1);
    oneWins(await Promise.all([a, b].map((app) => post(app, "/auth/passkey/authenticate", sent))));

    // Two ceremonies that claim the same counter: the second is a clone.
    const two = [await assertion(a, held, 2), await assertion(b, held, 2)];
    oneWins(
      await Promise.all([a, b].map((app, i) => post(app, "/auth/passkey/authenticate", two[i]))),
    );
    const after = await post(a, "/auth/passkey/authenticate", await assertion(a, held, 3));
    expect(after.status).not.toBe(200);
    await stop(a);
    await stop(b);
  }, 30_000);
});
