/**
 * Passkey (WebAuthn) Gate auth method plugin.
 *
 * Registration and authentication verify clientDataJSON origin + challenge,
 * authenticatorData rpId hash + UV, and ECDSA P-256 signature against the
 * stored SPKI public key. Challenges are bound to a ceremony sessionId (≤5m).
 * UV=false and cloned-authenticator counters are rejected.
 */

import { finishSignIn } from "../auth/finish-sign-in.ts";
import { IdentityError, linkAccount } from "../auth/identity.ts";
import {
  createPasskeyStore,
  type PasskeyCredential,
  type PasskeyStore,
} from "../auth/passkey-store.ts";
import {
  createVerificationStore,
  hashChallenge,
  type VerificationStore,
} from "../auth/verification.ts";
import { plugin, type PluginDef } from "../kernel/plugin.ts";
import {
  bindPublicAuth,
  bindSessionAuth,
  createMethodRuntime,
  fail,
  flow,
  resolveSharedIdentities,
  authSchemas,
  z,
  type AuthMethodOptions,
} from "./auth/shared.ts";
import { verifyWebAuthnCeremony } from "./passkey-webauthn.ts";
import { newId } from "../kernel/new-id.ts";

/** Options for {@link passkey}. */
export interface PasskeyOptions extends AuthMethodOptions {
  readonly passkeys?: PasskeyStore;
  readonly challenges?: VerificationStore;
  /** Relying party id (default `localhost`). */
  readonly rpId?: string;
  /**
   * Allowed `clientDataJSON.origin` values.
   * Default: `http://localhost` and `https://localhost`.
   */
  readonly origins?: readonly string[];
}

/**
 * Map WebAuthn verify failure reasons onto AuthFailed reasons.
 *
 * @param reason - Verifier reason
 */
function authFailedReason(reason: string): string {
  if (reason === "invalid_origin") return "invalid_origin";
  if (reason === "user_not_verified") return "user_not_verified";
  if (reason === "cloned_authenticator") return "reregister_required";
  return "invalid_credentials";
}

/**
 * Passkey register / authenticate with cryptographic WebAuthn verify (`oke_passkeys`).
 *
 * @param opts - Stores / RP id / allowed origins
 */
export function passkey(opts: PasskeyOptions = {}): PluginDef {
  const CeremonyIn = z.object({
    credentialId: z.string().min(1),
    publicKey: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    challenge: z.string().min(1),
    /** Opaque ceremony session id from options (challenge binding). */
    sessionId: z.string().min(1),
    clientDataJSON: z.string().min(1),
    authenticatorData: z.string().min(1),
    signature: z.string().min(1),
  });

  const { AuthFailed, AuthRateLimited, SessionTokensOut } = authSchemas();
  const runtime = createMethodRuntime(opts);
  const identities = resolveSharedIdentities(opts);
  const passkeys = opts.passkeys ?? runtime.context?.passkeys ?? createPasskeyStore();
  const challenges = opts.challenges ?? runtime.context?.verifications ?? createVerificationStore();
  // A planted passkey must not outlive the reclaim of an unverified account.
  runtime.context?.reclaim.push((userId) => passkeys.removeUser(userId));
  const rpId = opts.rpId ?? "localhost";
  const origins = opts.origins ?? ["http://localhost", "https://localhost"];

  const registerOptionsContract = {
    out: z.object({
      challenge: z.string(),
      sessionId: z.string(),
      rpId: z.string(),
      userId: z.string(),
    }),
    errors: { AuthFailed },
  };

  const registerOptions = flow("auth.passkeyRegisterOptions", {
    plane: "user",
    effects: {},
    do: async (_input, fx) => {
      const userId = fx.auth.userId;
      if (!userId) return fail("AuthFailed", { reason: "unauthenticated" });
      const challenge = newId();
      const sessionId = newId();
      const now = runtime.now();
      await challenges.add({
        id: newId(),
        identifier: `passkey-reg:${userId}`,
        value: await hashChallenge(challenge),
        expiresAt: now + 5 * 60 * 1000,
        createdAt: now,
        consumedAt: null,
        attempts: 0,
        sessionId,
      });
      return { challenge, sessionId, rpId, userId };
    },
  });

  const registerContract = {
    in: CeremonyIn.extend({
      publicKey: z.string().min(1),
      userId: z.string().min(1),
    }),
    out: z.object({ ok: z.literal(true) }),
    errors: { AuthFailed },
  };

  const register = flow("auth.passkeyRegister", {
    plane: "user",
    effects: {},
    do: async (input, fx) => {
      const sessionUser = fx.auth.userId;
      if (!sessionUser || sessionUser !== input.userId) {
        return fail("AuthFailed", { reason: "unauthenticated" });
      }
      const consumed = await consumeChallenge(
        challenges,
        `passkey-reg:${input.userId}`,
        input.challenge,
        input.sessionId,
        runtime.now(),
      );
      if (!consumed) return fail("AuthFailed", { reason: "invalid_credentials" });

      const verified = await verifyWebAuthnCeremony({
        expectedType: "webauthn.create",
        expectedChallenge: input.challenge,
        expectedOrigins: origins,
        rpId,
        publicKeySpkiB64url: input.publicKey,
        clientDataJSON: input.clientDataJSON,
        authenticatorData: input.authenticatorData,
        signature: input.signature,
      });
      if (!verified.ok) {
        return fail("AuthFailed", { reason: authFailedReason(verified.reason) });
      }
      // Refused before anything is written when another user holds this id.
      try {
        await linkAccount(identities, {
          provider: "passkey",
          providerAccountId: input.credentialId,
          userId: sessionUser,
          now: runtime.now,
        });
      } catch (err) {
        if (err instanceof IdentityError) {
          return fail("AuthFailed", { reason: "invalid_credentials" });
        }
        throw err;
      }
      const added = await passkeys.add({
        credentialId: input.credentialId,
        userId: sessionUser,
        publicKey: input.publicKey,
        counter: verified.signCount,
        createdAt: runtime.now(),
      });
      if (!added) return fail("AuthFailed", { reason: "invalid_credentials" });
      return { ok: true as const };
    },
  });

  async function removeClone(cred: PasskeyCredential) {
    console.warn(
      `[passkey] possible cloned authenticator: credentialId=${cred.credentialId} userId=${cred.userId}`,
    );
    await passkeys.remove(cred.credentialId);
    return fail("AuthFailed", { reason: "reregister_required" });
  }

  const authenticateOptionsContract = {
    in: z.object({ email: z.string().optional() }),
    out: z.object({
      challenge: z.string(),
      sessionId: z.string(),
      rpId: z.string(),
      allowCredentials: z.array(z.string()),
    }),
    errors: { AuthFailed, AuthRateLimited },
  };

  const authenticateOptions = flow("auth.passkeyAuthenticateOptions", {
    plane: "user",
    effects: {},
    do: async (input) => {
      const challenge = newId();
      const sessionId = newId();
      const now = runtime.now();
      const key = input.email?.trim().toLowerCase() || "anonymous";
      await challenges.add({
        id: newId(),
        identifier: `passkey-auth:${key}`,
        value: await hashChallenge(challenge),
        expiresAt: now + 5 * 60 * 1000,
        createdAt: now,
        consumedAt: null,
        attempts: 0,
        sessionId,
      });
      return { challenge, sessionId, rpId, allowCredentials: [] as string[] };
    },
  });

  const authenticateContract = {
    in: CeremonyIn.extend({
      challenge: z.string().min(1),
      /** Challenge bucket key from authenticate options (default `anonymous`). */
      email: z.string().optional(),
    }),
    out: SessionTokensOut,
    errors: { AuthFailed, AuthRateLimited },
  };

  const authenticate = flow("auth.passkeyAuthenticate", {
    plane: "user",
    effects: {},
    do: async (input) => {
      const cred = await passkeys.find(input.credentialId);
      if (!cred) return fail("AuthFailed", { reason: "invalid_credentials" });

      const bucket = input.email?.trim().toLowerCase() || "anonymous";
      const consumed = await consumeChallenge(
        challenges,
        `passkey-auth:${bucket}`,
        input.challenge,
        input.sessionId,
        runtime.now(),
      );
      if (!consumed) return fail("AuthFailed", { reason: "invalid_credentials" });

      const verified = await verifyWebAuthnCeremony({
        expectedType: "webauthn.get",
        expectedChallenge: input.challenge,
        expectedOrigins: origins,
        rpId,
        publicKeySpkiB64url: cred.publicKey,
        clientDataJSON: input.clientDataJSON,
        authenticatorData: input.authenticatorData,
        signature: input.signature,
        previousSignCount: cred.counter,
      });
      if (!verified.ok) {
        if (verified.reason === "cloned_authenticator") return removeClone(cred);
        return fail("AuthFailed", { reason: authFailedReason(verified.reason) });
      }
      // Another instance may have moved the counter past this one since the read.
      if (!(await passkeys.advance(cred.credentialId, verified.signCount))) {
        return removeClone(cred);
      }
      // A passkey checks the user on the device: no second factor.
      return finishSignIn(
        { sessions: runtime.sessions, crypto: runtime.crypto, context: runtime.context },
        cred.userId,
        false,
      );
    },
  });

  return plugin("passkey", { version: "0.0.1", config: { method: "passkey" } })
    .needs("auth")
    .binding(bindSessionAuth("/passkey/register/options", registerOptions, registerOptionsContract))
    .binding(bindSessionAuth("/passkey/register", register, registerContract))
    .binding(
      bindPublicAuth(
        "/passkey/authenticate/options",
        authenticateOptions,
        "otp",
        authenticateOptionsContract,
      ),
    )
    .binding(bindPublicAuth("/passkey/authenticate", authenticate, "otp", authenticateContract));
}

/**
 * Consume a single-use challenge bound to a ceremony sessionId.
 *
 * @param store - Challenge store
 * @param identifier - Bucket key
 * @param challenge - Raw challenge
 * @param sessionId - Ceremony session from options
 * @param now - Clock
 */
async function consumeChallenge(
  store: VerificationStore,
  identifier: string,
  challenge: string,
  sessionId: string,
  now: number,
): Promise<boolean> {
  const value = await hashChallenge(challenge);
  return (await store.take({ identifier, value, sessionId }, now)) !== undefined;
}

export { createPasskeyStore, type PasskeyCredential, type PasskeyStore };
