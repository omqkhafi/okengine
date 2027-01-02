/**
 * TOTP / email-OTP two-factor Gate auth method plugin.
 *
 * Login challenges are method-locked. Enrollment and method change are
 * privileged (step-up) and Forbidden while an unresolved login challenge exists.
 */

import { constantTimeEqual } from "../auth/constant-time.ts";
import { finishSignIn } from "../auth/finish-sign-in.ts";
import { IdentityError, ensureUserExists, getUserById, normalizeEmail } from "../auth/identity.ts";
import { patchActiveGateAuthContext } from "../auth/method-context.ts";
import { sealOtp, sealTotpSecret, unsealTotpSecret } from "../auth/otp-seal.ts";
import {
  clearLoginGuesses,
  clearStepUpGuesses,
  consumeStepUp,
  countLoginGuess,
  countStepUpGuess,
  findStepUp,
  getChallenge,
  grantStepUp,
  hasActiveChallenge,
  issueChallenge,
  MAX_TWO_FACTOR_ATTEMPTS,
  twoFactorConfirmIdentifier,
  twoFactorEmailOtpIdentifier,
  type TwoFactorRequiredOut,
} from "../auth/two-factor-challenge.ts";
import {
  createTwoFactorStore,
  type TwoFactorPending,
  type TwoFactorRow,
  type TwoFactorStore,
} from "../auth/two-factor-store.ts";
import {
  createVerificationStore,
  generateOtp,
  hashChallenge,
  type VerificationStore,
} from "../auth/verification.ts";
import { channel } from "../elements/channel.ts";
import { plugin, type PluginDef } from "../kernel/plugin.ts";
import {
  bindPublicAuth,
  bindSessionAuth,
  createMethodRuntime,
  fail,
  flow,
  resolveMethodSecret,
  resolveSharedIdentities,
  authSchemas,
  z,
  type AuthMethodOptions,
} from "./auth/shared.ts";
import { newId } from "../kernel/new-id.ts";

/** Options for {@link twoFactor}. */
export interface TwoFactorOptions extends AuthMethodOptions {
  readonly factors?: TwoFactorStore;
  /** Issuer label for otpauth URLs (default `oke`). */
  readonly issuer?: string;
  /** Challenges, step-up grants and emailed codes (defaults to `gate.auth`'s). */
  readonly verifications?: VerificationStore;
  /** Expose `devOtp` on login challenge / change-method when email_otp. */
  readonly exposeDevOtp?: boolean;
}

/** How long an emailed second-factor code lives. */
const EMAIL_OTP_TTL_MS = 10 * 60 * 1000;

/**
 * Enrol, verify, change and disable TOTP or email OTP two-factor (`oke_two_factor`).
 * A new method is active once the user confirms a code of it.
 *
 * @param opts - Secret / session / factor store
 */
export function twoFactor(opts: TwoFactorOptions = {}): PluginDef {
  const EnableOut = z.object({
    secret: z.string(),
    otpauthUrl: z.string(),
    recoveryCodes: z.array(z.string()),
    method: z.literal("totp"),
  });

  const { AuthFailed, AuthRateLimited, Forbidden, SessionTokensOut } = authSchemas();
  const runtime = createMethodRuntime(opts);
  const context = runtime.context;
  const identities = resolveSharedIdentities(opts);
  const factors = opts.factors ?? context?.factors ?? createTwoFactorStore();
  const issuer = opts.issuer ?? "oke";
  const secret = resolveMethodSecret(opts);
  const verifications = opts.verifications ?? context?.verifications ?? createVerificationStore();
  const exposeDevOtp = opts.exposeDevOtp === true;

  const TWO_FACTOR_EMAIL_BODIES = {
    en: {
      subject: "Your two-factor code",
      text: "Your two-factor sign-in code is: {{otp}}\n",
      html: "<p>Your two-factor sign-in code is:</p><p><strong>{{otp}}</strong></p>",
    },
    ar: {
      subject: "رمز التحقق بخطوتين",
      text: "رمز التحقق بخطوتين هو: {{otp}}\n",
      html: '<p dir="rtl">رمز التحقق بخطوتين هو:</p><p dir="rtl"><strong>{{otp}}</strong></p>',
    },
  } as const;

  const emailTmpl = channel.email({ from: "OKE <no-reply@oke.local>" }).template("auth-2fa-email", {
    description: "Two-factor email OTP",
    schema: z.object({ email: z.string(), otp: z.string() }),
    locales: ["en", "ar"],
    catalog: TWO_FACTOR_EMAIL_BODIES,
  });

  /** Where the user's emailed codes go. */
  async function addressOf(userId: string, row: TwoFactorRow) {
    const email = row.email ?? (await getUserById(identities, userId))?.email;
    return email?.includes("@") ? email : undefined;
  }

  /** Make a new emailed code, replacing the user's earlier one under `identifier`. */
  async function newEmailCode(identifier: string, email: string, now: number): Promise<string> {
    const otpCode = generateOtp(6);
    await verifications.invalidate(identifier, now);
    await verifications.add({
      id: newId(),
      identifier,
      value: await hashChallenge(otpCode),
      expiresAt: now + EMAIL_OTP_TTL_MS,
      createdAt: now,
      consumedAt: null,
      attempts: 0,
      sealedOtp: await sealOtp(secret, otpCode),
      lastDeliveredAt: now,
      lastChannel: "email",
      email,
      phone: null,
    });
    return otpCode;
  }

  async function provisionEmailOtp(userId: string, row: TwoFactorRow, now: number) {
    const email = await addressOf(userId, row);
    if (!email) return undefined;
    return newEmailCode(twoFactorEmailOtpIdentifier(userId), email, now);
  }

  async function beginLoginChallenge(
    userId: string,
    first: { readonly provenEmail?: string },
  ): Promise<TwoFactorRequiredOut | null> {
    const row = await factors.find(userId);
    if (!row?.enabled) return null;
    // A code to the address the first factor just proved would prove nothing.
    if (row.method === "email_otp" && first.provenEmail !== undefined) {
      const address = await addressOf(userId, row);
      if (address && normalizeEmail(address) === normalizeEmail(first.provenEmail)) return null;
    }
    const now = runtime.now();
    const challengeId = await issueChallenge(verifications, userId, row.method, now);
    let devOtp: string | undefined;
    if (row.method === "email_otp") {
      const code = await provisionEmailOtp(userId, row, now);
      if (exposeDevOtp && code) devOtp = code;
    }
    return {
      twoFactorRequired: true as const,
      challengeId,
      method: row.method,
      userId,
      ...(devOtp ? { devOtp } : {}),
    };
  }

  patchActiveGateAuthContext({ twoFactor: { beginLoginChallenge } });
  // A planted second factor must not outlive the reclaim of an unverified account.
  context?.reclaim.push((userId) => factors.remove(userId));

  /** The TOTP time step `code` is for, or `undefined`. */
  async function totpStep(sealed: string, code: string, now: number) {
    return matchTotp(await unsealTotpSecret(secret, sealed), code, Math.floor(now / 1000));
  }

  /** Redeem the newest emailed code under `identifier`. */
  async function redeemEmailCode(identifier: string, code: string, now: number) {
    const held = await verifications.findActive(identifier, now);
    if (!held) return false;
    const hash = await hashChallenge(code);
    return verifications.redeem(held.id, hash, MAX_TWO_FACTOR_ATTEMPTS, now);
  }

  /** A code of the active factor. A TOTP step and a recovery code work once. */
  async function verifyCurrentFactor(row: TwoFactorRow, code: string, now: number) {
    const trimmed = code.trim().replace(/\s+/g, "");
    if (row.method === "email_otp") {
      return redeemEmailCode(twoFactorEmailOtpIdentifier(row.userId), trimmed, now);
    }
    const step = await totpStep(row.secret, trimmed, now);
    if (step !== undefined) return factors.useStep(row.userId, step);
    return factors.useRecovery(row.userId, await sha256Hex(trimmed));
  }

  /** A fresh TOTP secret and recovery codes, and the offer that holds them sealed. */
  async function newTotpOffer(userId: string) {
    const totpSecret = generateBase32Secret(20);
    const recoveryCodes = Array.from({ length: 8 }, () => randomRecoveryCode());
    const offer: TwoFactorPending = {
      method: "totp",
      secret: await sealTotpSecret(secret, totpSecret),
      recoveryHashes: await Promise.all(recoveryCodes.map(sha256Hex)),
    };
    const label = encodeURIComponent(userId);
    const otpauthUrl = `otpauth://totp/${encodeURIComponent(issuer)}:${label}?secret=${totpSecret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
    const out = { secret: totpSecret, otpauthUrl, recoveryCodes, method: "totp" as const };
    return { offer, out };
  }

  const enableContract = {
    out: EnableOut,
    errors: { AuthFailed, Forbidden },
  };

  const enable = flow("auth.twoFactorEnable", {
    plane: "user",
    effects: {},
    do: async (_input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const now = runtime.now();
      if (await hasActiveChallenge(verifications, userId, now)) {
        return fail("Forbidden", { reason: "active_2fa_challenge" });
      }
      try {
        await ensureUserExists(identities, userId, now);
      } catch (err) {
        if (err instanceof IdentityError) {
          return fail("AuthFailed", { reason: "unauthenticated" });
        }
        throw err;
      }
      // Replacing an active factor needs a step-up; a first enrolment does not.
      if ((await factors.find(userId))?.enabled) {
        if (!(await consumeStepUp(verifications, userId, ["enroll", "change"], now))) {
          return fail("Forbidden", { reason: "step_up_required" });
        }
        await grantStepUp(verifications, userId, "change", now);
      }
      const { offer, out } = await newTotpOffer(userId);
      await factors.offer(userId, offer, now);
      return out;
    },
  });

  const verifyContract = {
    in: z.object({
      challengeId: z.string().min(1),
      code: z.string().min(4).max(16),
    }),
    out: SessionTokensOut,
    errors: { AuthFailed, AuthRateLimited },
  };

  const verify = flow("auth.twoFactorVerify", {
    plane: "user",
    effects: {},
    do: async (input) => {
      const now = runtime.now();
      const refused = () => fail("AuthFailed", { reason: "invalid_credentials" });
      const challenge = await getChallenge(verifications, input.challengeId, now);
      if (!challenge) return refused();
      const row = await factors.find(challenge.userId);
      if (!row?.enabled || row.method !== challenge.method) return refused();
      // Counted before the code is checked, on every instance: per user across
      // challenges, then per challenge.
      if (!(await countLoginGuess(verifications, challenge.userId, now))) return refused();
      const guesses = await verifications.attempt(challenge.id, MAX_TWO_FACTOR_ATTEMPTS, now);
      if (guesses === undefined) return refused();
      if (!(await verifyCurrentFactor(row, input.code, now))) {
        if (guesses >= MAX_TWO_FACTOR_ATTEMPTS) await verifications.consume(challenge.id, now);
        return refused();
      }
      if (!(await verifications.consume(challenge.id, now))) return refused();
      await clearLoginGuesses(verifications, challenge.userId, now);
      return finishSignIn(
        { sessions: runtime.sessions, crypto: runtime.crypto, context },
        challenge.userId,
        false,
      );
    },
  });

  const stepUpContract = {
    in: z.object({
      code: z.string().min(4).max(16),
      purpose: z.enum(["enroll", "change", "disable"]).default("enroll"),
    }),
    out: z.object({ ok: z.literal(true), purpose: z.enum(["enroll", "change", "disable"]) }),
    errors: { AuthFailed, Forbidden },
  };

  const stepUpFlow = flow("auth.twoFactorStepUp", {
    plane: "user",
    effects: { sends: ["auth-2fa-email"] },
    do: async (input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const now = runtime.now();
      if (await hasActiveChallenge(verifications, userId, now)) {
        return fail("Forbidden", { reason: "active_2fa_challenge" });
      }
      const row = await factors.find(userId);
      if (!row?.enabled) return fail("AuthFailed", { reason: "invalid_credentials" });
      // Ensure email OTP is provisioned if caller needs a fresh code for step-up.
      if (row.method === "email_otp") {
        const held = await verifications.findActive(twoFactorEmailOtpIdentifier(userId), now);
        if (!held) await provisionEmailOtp(userId, row, now);
      }
      if (
        !(await countStepUpGuess(verifications, userId, now)) ||
        !(await verifyCurrentFactor(row, input.code, now))
      ) {
        return fail("AuthFailed", { reason: "invalid_credentials" });
      }
      await clearStepUpGuesses(verifications, userId, now);
      const purpose = input.purpose;
      await grantStepUp(verifications, userId, purpose, now);
      return { ok: true as const, purpose };
    },
  });

  const changeMethodContract = {
    in: z.object({
      method: z.enum(["totp", "email_otp"]),
      /** Required when switching to email_otp if the identity has no email. */
      email: z.string().min(3).optional(),
    }),
    out: z.union([
      EnableOut,
      z.object({
        ok: z.literal(true),
        method: z.literal("email_otp"),
        pending: z.literal(true),
        devOtp: z.string().optional(),
      }),
    ]),
    errors: { AuthFailed, Forbidden },
  };

  const changeMethod = flow("auth.twoFactorChangeMethod", {
    plane: "user",
    effects: { sends: ["auth-otp", emailTmpl.name] },
    do: async (input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const now = runtime.now();
      if (await hasActiveChallenge(verifications, userId, now)) {
        return fail("Forbidden", { reason: "active_2fa_challenge" });
      }
      if (!(await consumeStepUp(verifications, userId, ["change", "enroll"], now))) {
        return fail("Forbidden", { reason: "step_up_required" });
      }
      const current = await factors.find(userId);
      if (!current?.enabled) {
        return fail("AuthFailed", { reason: "invalid_credentials" });
      }
      if (input.method === "totp") {
        const { offer, out } = await newTotpOffer(userId);
        await factors.offer(userId, offer, now);
        // Re-grant so confirm can proceed in the same privileged window.
        await grantStepUp(verifications, userId, "change", now);
        return out;
      }
      // email_otp — confirm with the emailed code
      const email = input.email ?? (await addressOf(userId, current));
      if (!email || !email.includes("@")) {
        return fail("AuthFailed", { reason: "invalid_email" });
      }
      await factors.offer(
        userId,
        { method: "email_otp", secret: "", recoveryHashes: [], email },
        now,
      );
      const code = await newEmailCode(twoFactorConfirmIdentifier(userId), email, now);
      await fx.deliverOtp({
        channels: ["email"],
        templates: { email: emailTmpl.name, sms: emailTmpl.name, whatsapp: emailTmpl.name },
        email,
        data: { otp: code, email },
      });
      await grantStepUp(verifications, userId, "change", now);
      return {
        ok: true as const,
        method: "email_otp" as const,
        pending: true as const,
        ...(exposeDevOtp ? { devOtp: code } : {}),
      };
    },
  });

  const confirmChangeContract = {
    in: z.object({
      code: z.string().min(4).max(16),
    }),
    out: z.object({
      ok: z.literal(true),
      method: z.enum(["totp", "email_otp"]),
    }),
    errors: { AuthFailed, Forbidden },
  };

  const confirmChange = flow("auth.twoFactorConfirmChange", {
    plane: "user",
    effects: {},
    do: async (input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const now = runtime.now();
      if (await hasActiveChallenge(verifications, userId, now)) {
        return fail("Forbidden", { reason: "active_2fa_challenge" });
      }
      const refused = () => fail("AuthFailed", { reason: "invalid_credentials" });
      const current = await factors.find(userId);
      // Replacing an active factor needs the grant; a first enrolment has none.
      let grant: string | undefined;
      if (current?.enabled) {
        grant = await findStepUp(verifications, userId, ["change", "enroll"], now);
        if (grant === undefined) return fail("Forbidden", { reason: "step_up_required" });
      }
      const offer = current?.pending;
      if (!offer) return refused();
      const code = input.code.trim().replace(/\s+/g, "");
      let step: number | null = null;
      if (offer.method === "totp") {
        const matched = await totpStep(offer.secret, code, now);
        if (matched === undefined) return refused();
        step = matched;
      } else if (!(await redeemEmailCode(twoFactorConfirmIdentifier(userId), code, now))) {
        return refused();
      }
      if (grant !== undefined && !(await verifications.consume(grant, now))) return refused();
      if (!(await factors.confirm(userId, offer, step, now))) return refused();
      return { ok: true as const, method: offer.method };
    },
  });

  const requestEmailOtpContract = {
    in: z.object({
      challengeId: z.string().min(1).optional(),
    }),
    out: z.object({
      ok: z.literal(true),
      devOtp: z.string().optional(),
    }),
    errors: { AuthFailed, AuthRateLimited, Forbidden },
  };

  const requestEmailOtp = flow("auth.twoFactorRequestEmailOtp", {
    plane: "user",
    effects: { sends: ["auth-otp", emailTmpl.name] },
    do: async (input, fx) => {
      const now = runtime.now();
      let userId = fx.auth.userId;
      if (input.challengeId) {
        const challenge = await getChallenge(verifications, input.challengeId, now);
        if (!challenge) return fail("AuthFailed", { reason: "invalid_credentials" });
        if (challenge.method !== "email_otp") {
          return fail("Forbidden", { reason: "method_locked" });
        }
        userId = challenge.userId;
      }
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const row = await factors.find(userId);
      if (!row?.enabled || row.method !== "email_otp") {
        return fail("AuthFailed", { reason: "invalid_credentials" });
      }
      const code = await provisionEmailOtp(userId, row, now);
      if (!code) return fail("AuthFailed", { reason: "invalid_credentials" });
      const email = await addressOf(userId, row);
      if (email) {
        await fx.deliverOtp({
          channels: ["email"],
          templates: { email: emailTmpl.name, sms: emailTmpl.name, whatsapp: emailTmpl.name },
          email,
          data: { otp: code, email },
        });
      }
      return {
        ok: true as const,
        ...(exposeDevOtp ? { devOtp: code } : {}),
      };
    },
  });

  const disableContract = {
    out: z.object({ ok: z.literal(true) }),
    errors: { AuthFailed, Forbidden },
  };

  const disable = flow("auth.twoFactorDisable", {
    plane: "user",
    effects: {},
    do: async (_input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const now = runtime.now();
      if (await hasActiveChallenge(verifications, userId, now)) {
        return fail("Forbidden", { reason: "active_2fa_challenge" });
      }
      if ((await factors.find(userId))?.enabled) {
        if (!(await consumeStepUp(verifications, userId, ["disable", "change"], now))) {
          return fail("Forbidden", { reason: "step_up_required" });
        }
      }
      await factors.remove(userId);
      return { ok: true as const };
    },
  });

  return plugin("twoFactor", { version: "0.0.1", config: { method: "two-factor" } })
    .needs("auth")
    .channelTemplate(emailTmpl)
    .binding(bindSessionAuth("/two-factor/enable", enable, enableContract))
    .binding(bindPublicAuth("/two-factor/verify", verify, "otp", verifyContract))
    .binding(bindSessionAuth("/two-factor/step-up", stepUpFlow, stepUpContract))
    .binding(bindSessionAuth("/two-factor/change-method", changeMethod, changeMethodContract))
    .binding(bindSessionAuth("/two-factor/confirm-change", confirmChange, confirmChangeContract))
    .binding(
      bindPublicAuth(
        "/two-factor/request-email-otp",
        requestEmailOtp,
        "otp",
        requestEmailOtpContract,
      ),
    )
    .binding(bindSessionAuth("/two-factor/disable", disable, disableContract));
}

/**
 * Verify a 6-digit TOTP against a base32 secret (RFC 6238, 30s step, ±1 window).
 *
 * @param secretBase32 - Shared secret
 * @param code - Submitted code
 * @param nowSec - Epoch seconds (test injection)
 */
export async function verifyTotp(
  secretBase32: string,
  code: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  return (await matchTotp(secretBase32, code, nowSec)) !== undefined;
}

/** The latest time step in the window whose code is `code`. */
async function matchTotp(
  secretBase32: string,
  code: string,
  nowSec: number,
): Promise<number | undefined> {
  if (!/^\d{6}$/.test(code)) return undefined;
  const key = base32Decode(secretBase32);
  const counter = Math.floor(nowSec / 30);
  // Compare every window with constant-time equality — never short-circuit on
  // the first match (avoids leaking which step matched via `===` timing).
  let matched: number | undefined;
  for (let w = -1; w <= 1; w++) {
    const otp = await hotp(key, counter + w);
    if (constantTimeEqual(otp, code)) matched = counter + w;
  }
  return matched;
}

async function hotp(key: Uint8Array, counter: number): Promise<string> {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, msg));
  const offset = sig[sig.length - 1]! & 0x0f;
  const bin =
    ((sig[offset]! & 0x7f) << 24) |
    ((sig[offset + 1]! & 0xff) << 16) |
    ((sig[offset + 2]! & 0xff) << 8) |
    (sig[offset + 3]! & 0xff);
  return (bin % 1_000_000).toString().padStart(6, "0");
}

function generateBase32Secret(byteLen: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLen));
  return base32Encode(bytes);
}

function randomRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input: string): Uint8Array {
  const cleaned = input
    .replace(/=+$/, "")
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = B32.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export { createTwoFactorStore, type TwoFactorPending, type TwoFactorRow, type TwoFactorStore };
