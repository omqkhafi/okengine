/**
 * Every way to sign in: the session's scopes, whether the second factor is
 * asked for, and the two-factor rules.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { AuthStoreUnavailableError } from "../auth/sessions.ts";
import { createTwoFactorStore, type TwoFactorStore } from "../auth/two-factor-store.ts";
import { memoryVaultDriver } from "../drivers/index.ts";
import { oke } from "../kernel/app.ts";
import { resetFlowSeq } from "../kernel/flow.ts";
import { resetBindings } from "../kernel/on.ts";
import { anonymous } from "./anonymous.ts";
import { magicLink } from "./magic-link.ts";
import { oauth } from "./oauth.ts";
import { otp } from "./otp.ts";
import { passkey } from "./passkey.ts";
import { b64urlEncode } from "./passkey-webauthn.ts";
import {
  buildCeremony,
  generatePasskeyKeypair,
  generateTotpForTest,
} from "./sign-in-test-helpers.ts";
import { twoFactor } from "./two-factor.ts";
import { username } from "./username.ts";

afterEach(() => {
  resetBindings();
  resetFlowSeq();
});

const SECRET = "sign-ins-test-secret";
const PASSWORD = "CorrectHorse1!";
const SCOPES = ["notes:read"];
/** The clock of the app, in seconds. A TOTP step is 30 s. */
const NOW_SEC = 1_800_000_000;

async function boot(factors: TwoFactorStore = createTwoFactorStore()) {
  const app = oke({
    name: `sign-ins-${crypto.randomUUID()}`,
    env: "test",
    registry: "ignore",
    gate: {
      auth: {
        secret: SECRET,
        emailAndPassword: { enabled: true },
        scopes: () => SCOPES,
        now: () => NOW_SEC * 1000,
      },
    },
  })
    .plug(username())
    .plug(anonymous())
    .plug(magicLink({ exposeDevToken: true }))
    .plug(otp({ mode: "app", channels: ["email", "sms"], exposeDevOtp: true }))
    .plug(twoFactor({ factors, exposeDevOtp: true }))
    .plug(passkey({ origins: ["http://localhost"] }))
    .plug(
      oauth({
        secret: SECRET,
        providers: {
          facebook: {
            enabled: true,
            clientId: "fb-client",
            redirectUri: "http://localhost/auth/oauth/callback/facebook",
          },
        },
        fetch: (async (input: string | URL | Request) =>
          Response.json(
            String(input instanceof Request ? input.url : input).includes("access_token")
              ? { access_token: "fb-at" }
              : { id: "fb-user", name: "Face" },
          )) as typeof fetch,
      }),
    );
  await app.boot({
    env: "test",
    vault: {
      chain: [
        {
          driver: memoryVaultDriver,
          source: "driver",
          options: { secrets: { OAUTH_FACEBOOK_CLIENT_SECRET: "fb-secret" } },
        },
      ],
    },
  });
  return app;
}

type App = Awaited<ReturnType<typeof boot>>;

let caller = 0;
/** A new IP each time, so no test runs into a rate limit. */
const ip = () => `198.51.100.${++caller % 250}`;

async function send(app: App, path: string, body?: unknown, accessToken?: string) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip(),
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const json = (await response.json()) as {
    data?: Record<string, unknown>;
    error?: { code?: string; data?: { reason?: string } };
  };
  return {
    status: response.status,
    data: (json.data ?? {}) as Record<string, string>,
    scopes: (json.data as { scopes?: string[] } | undefined)?.scopes,
    reason: json.error?.data?.reason,
  };
}

type Answer = Awaited<ReturnType<typeof send>>;

const code = (secret: string, step = 0) => generateTotpForTest(secret, NOW_SEC + step * 30);

/** Enrol TOTP, confirmed with the code of the previous step. */
async function enrol(app: App, accessToken: string) {
  const enabled = await send(app, "/auth/two-factor/enable", {}, accessToken);
  expect(enabled.status).toBe(200);
  const secret = enabled.data["secret"]!;
  const recovery = enabled.data["recoveryCodes"] as unknown as string[];
  const confirmed = await send(
    app,
    "/auth/two-factor/confirm-change",
    { code: await code(secret, -1) },
    accessToken,
  );
  expect(confirmed.status).toBe(200);
  return { secret, recovery };
}

/** Change the factor to codes emailed to `email`, and confirm it. */
async function moveToEmail(app: App, accessToken: string, secret: string, email: string) {
  const elevated = await send(
    app,
    "/auth/two-factor/step-up",
    { code: await code(secret), purpose: "change" },
    accessToken,
  );
  expect(elevated.status).toBe(200);
  const changed = await send(
    app,
    "/auth/two-factor/change-method",
    { method: "email_otp", email },
    accessToken,
  );
  expect(changed.status).toBe(200);
  const confirmed = await send(
    app,
    "/auth/two-factor/confirm-change",
    { code: changed.data["devOtp"] },
    accessToken,
  );
  expect(confirmed.status).toBe(200);
}

const verify = (app: App, challengeId: string, value: string) =>
  send(app, "/auth/two-factor/verify", { challengeId, code: value });

/** A session with the live scopes. Returns its access token. */
async function expectSession(app: App, answer: Answer): Promise<string> {
  expect(answer.status).toBe(200);
  expect(answer.data["twoFactorRequired"]).toBeUndefined();
  const token = answer.data["accessToken"]!;
  expect((await send(app, "/auth/me", undefined, token)).scopes).toEqual(SCOPES);
  return token;
}

function expectChallenge(answer: Answer): string {
  expect(answer.status).toBe(200);
  expect(answer.data["twoFactorRequired"]).toBeTrue();
  expect(answer.data["accessToken"]).toBeUndefined();
  return answer.data["challengeId"]!;
}

const usernameSignIn = (app: App, name: string) =>
  send(app, "/auth/sign-in/username", { username: name, password: PASSWORD });

async function magicSignIn(app: App, email: string) {
  const asked = await send(app, "/auth/magic-link/request", { email });
  return send(app, "/auth/magic-link/verify", { token: asked.data["devToken"] });
}

async function otpSignIn(app: App, to: { email: string } | { phone: string }) {
  const asked = await send(app, "/auth/otp/request", to);
  return send(app, "/auth/otp/verify", { ...to, otp: asked.data["devOtp"] });
}

describe("every sign-in gives the live scopes, and asks for the second factor or not", () => {
  const asks: ReadonlyArray<
    readonly [string, (app: App) => Promise<Answer>, (app: App) => Promise<Answer>]
  > = [
    [
      "email and password",
      (app) => send(app, "/auth/sign-up/email", { email: "a@example.com", password: PASSWORD }),
      (app) => send(app, "/auth/sign-in/email", { email: "a@example.com", password: PASSWORD }),
    ],
    [
      "username",
      (app) => send(app, "/auth/sign-up/username", { username: "amal", password: PASSWORD }),
      (app) => usernameSignIn(app, "amal"),
    ],
    [
      "magic link",
      (app) => magicSignIn(app, "link@example.com"),
      (app) => magicSignIn(app, "link@example.com"),
    ],
    [
      "emailed code",
      (app) => otpSignIn(app, { email: "otp@example.com" }),
      (app) => otpSignIn(app, { email: "otp@example.com" }),
    ],
    [
      "phone code",
      (app) => otpSignIn(app, { phone: "+966500000001" }),
      (app) => otpSignIn(app, { phone: "+966500000001" }),
    ],
  ];

  test.each(asks)("%s: asked", async (_name, first, again) => {
    const app = await boot();
    const token = await expectSession(app, await first(app));
    const { secret } = await enrol(app, token);
    const challengeId = expectChallenge(await again(app));
    await expectSession(app, await verify(app, challengeId, await code(secret)));
    await app.stop();
  });

  test("anonymous: a session", async () => {
    const app = await boot();
    await expectSession(app, await send(app, "/auth/sign-in/anonymous", {}));
    await app.stop();
  });

  test("passkey: not asked", async () => {
    const app = await boot();
    const user = await send(app, "/auth/sign-up/username", {
      username: "keys",
      password: PASSWORD,
    });
    const token = user.data["accessToken"]!;
    const keys = await generatePasskeyKeypair();
    const credentialId = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const ceremony = async (path: string, type: "webauthn.create" | "webauthn.get") => {
      const options = (await send(app, path, {}, token)).data;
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
          signCount: type === "webauthn.create" ? 0 : 1,
        })),
      };
    };
    const registration = await ceremony("/auth/passkey/register/options", "webauthn.create");
    const registered = await send(
      app,
      "/auth/passkey/register",
      { ...registration, credentialId, publicKey: keys.publicKeyB64 },
      token,
    );
    expect(registered.status).toBe(200);
    await enrol(app, token);
    const assertion = await ceremony("/auth/passkey/authenticate/options", "webauthn.get");
    await expectSession(
      app,
      await send(app, "/auth/passkey/authenticate", { ...assertion, credentialId }),
    );
    await app.stop();
  });

  test("OAuth: not asked", async () => {
    const app = await boot();
    const signIn = async () => {
      const started = await send(app, "/auth/oauth/facebook/start", { provider: "facebook" });
      const state = new URL(started.data["authorizationUrl"]!).searchParams.get("state");
      return send(app, `/auth/oauth/callback/facebook?code=c&state=${state}`);
    };
    const token = await expectSession(app, await signIn());
    await enrol(app, token);
    await expectSession(app, await signIn());
    await app.stop();
  });

  test("an emailed second factor is skipped after a code to the same address only", async () => {
    const app = await boot();
    const email = "same@example.com";
    const token = await expectSession(app, await magicSignIn(app, email));
    const { secret } = await enrol(app, token);
    await moveToEmail(app, token, secret, email);
    await expectSession(app, await magicSignIn(app, email));
    await expectSession(app, await otpSignIn(app, { email }));
    await app.stop();
  });

  test("a password proves nothing about the inbox: the emailed code is asked, and sent", async () => {
    const app = await boot();
    const user = await send(app, "/auth/sign-up/username", {
      username: "inbox",
      password: PASSWORD,
    });
    const token = user.data["accessToken"]!;
    const { secret } = await enrol(app, token);
    await moveToEmail(app, token, secret, "inbox@example.com");
    const challengeId = expectChallenge(await usernameSignIn(app, "inbox"));
    const asked = await send(app, "/auth/two-factor/request-email-otp", { challengeId });
    expect(asked.status).toBe(200);
    await expectSession(app, await verify(app, challengeId, asked.data["devOtp"]!));
    await app.stop();
  });

  test("an emailed second factor at another address is asked after a magic link", async () => {
    const app = await boot();
    const token = await expectSession(app, await magicSignIn(app, "one@example.com"));
    const { secret } = await enrol(app, token);
    await moveToEmail(app, token, secret, "elsewhere@example.com");
    expectChallenge(await magicSignIn(app, "one@example.com"));
    await app.stop();
  });
});

describe("two-factor rules", () => {
  async function enrolled(app: App, name = "rules") {
    const user = await send(app, "/auth/sign-up/username", { username: name, password: PASSWORD });
    const token = user.data["accessToken"]!;
    return { token, ...(await enrol(app, token)) };
  }
  const challenge = async (app: App, name = "rules") =>
    expectChallenge(await usernameSignIn(app, name));

  test("an enrolment that was not confirmed is not asked for", async () => {
    const app = await boot();
    const user = await send(app, "/auth/sign-up/username", {
      username: "rules",
      password: PASSWORD,
    });
    const token = user.data["accessToken"]!;
    await send(app, "/auth/two-factor/enable", {}, token);
    await expectSession(app, await usernameSignIn(app, "rules"));
    const wrong = await send(app, "/auth/two-factor/confirm-change", { code: "000000" }, token);
    expect(wrong.status).not.toBe(200);
    await expectSession(app, await usernameSignIn(app, "rules"));
    await app.stop();
  });

  test.each(["totp", "recovery"])("the fifth wrong %s code ends the challenge", async (kind) => {
    const app = await boot();
    const { secret, recovery } = await enrolled(app);
    const challengeId = await challenge(app);
    for (let i = 0; i < 5; i++) {
      const wrong = kind === "totp" ? "000000" : "ffffffffff";
      expect((await verify(app, challengeId, wrong)).status).not.toBe(200);
    }
    const right = kind === "totp" ? await code(secret) : recovery[0]!;
    expect((await verify(app, challengeId, right)).status).not.toBe(200);
    await app.stop();
  });

  test("a TOTP code and a recovery code work once", async () => {
    const app = await boot();
    const { secret, recovery } = await enrolled(app);
    for (const value of [await code(secret), recovery[0]!]) {
      expect((await verify(app, await challenge(app), value)).status).toBe(200);
      expect((await verify(app, await challenge(app), value)).status).not.toBe(200);
    }
    await app.stop();
  });

  test("step-up stops after five wrong codes", async () => {
    const app = await boot();
    const { token, secret } = await enrolled(app);
    const stepUp = async (value: string) =>
      (await send(app, "/auth/two-factor/step-up", { code: value }, token)).status;
    for (let i = 0; i < 5; i++) expect(await stepUp("000000")).not.toBe(200);
    expect(await stepUp(await code(secret))).not.toBe(200);
    await app.stop();
  });

  test("a factor that cannot be read is 503, never a session", async () => {
    const factors = createTwoFactorStore();
    let down = false;
    const app = await boot({
      ...factors,
      find: (userId) => {
        if (down) return Promise.reject(new AuthStoreUnavailableError(new Error("down")));
        return factors.find(userId);
      },
    });
    await enrolled(app);
    down = true;
    for (const answer of [
      await usernameSignIn(app, "rules"),
      await magicSignIn(app, "down@example.com"),
      await otpSignIn(app, { phone: "+966500000009" }),
    ]) {
      expect(answer.status).toBe(503);
      expect(answer.data["accessToken"]).toBeUndefined();
    }
    await app.stop();
  });
});

describe("wrong two-factor codes are counted per user, across challenges", () => {
  /** A user with TOTP on; `challenge` signs in again and returns the new challenge. */
  async function guarded(name: string) {
    const app = await boot();
    const made = await send(app, "/auth/sign-up/username", {
      username: name,
      password: PASSWORD,
    });
    const { secret } = await enrol(app, made.data["accessToken"]!);
    const challenge = async () => expectChallenge(await usernameSignIn(app, name));
    /** `count` wrong codes, five to a challenge. */
    const guess = async (count: number) => {
      let id = "";
      for (let i = 0; i < count; i++) {
        if (i % 5 === 0) id = await challenge();
        expect((await verify(app, id, "000000")).status).not.toBe(200);
      }
    };
    return { app, secret, challenge, guess };
  }

  test("after 20 wrong codes a new challenge refuses the right one", async () => {
    const { app, secret, challenge, guess } = await guarded("guessed");
    await guess(20);
    expect((await verify(app, await challenge(), await code(secret))).status).not.toBe(200);
    await app.stop();
  });

  test("a right code clears the count", async () => {
    const { app, secret, challenge, guess } = await guarded("cleared");
    await guess(19);
    expect((await verify(app, await challenge(), await code(secret))).status).toBe(200);
    await guess(19);
    expect((await verify(app, await challenge(), await code(secret, 1))).status).toBe(200);
    await app.stop();
  });
});
