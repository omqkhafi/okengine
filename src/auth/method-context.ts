/**
 * Active Gate auth context for method plugins plugged on the same app.
 *
 * Set during `oke({ gate: { auth } })` so `.plug(username())` etc. share
 * the app session store, HMAC secret, password policy, hash knobs, and
 * breach check without callers re-passing them.
 */

import type { PasswordHashOptions } from "../runtime/types.ts";
import { revokeUserApiKeys, type ApiKeyStore } from "./api-keys.ts";
import type { BreachCheckFn } from "./breach-check.ts";
import type { IdentityStore } from "./identity.ts";
import type { LiveScopes } from "./live-scopes.ts";
import type { PasskeyStore } from "./passkey-store.ts";
import type { PasswordPolicyOptions } from "./password-policy.ts";
import type { SessionCrypto, SessionStore } from "./sessions.ts";
import type { TwoFactorRequiredOut } from "./two-factor-challenge.ts";
import type { TwoFactorStore } from "./two-factor-store.ts";
import type { VerificationStore } from "./verification.ts";

/**
 * Bridge registered by `twoFactor()` so first-factor sign-in can withhold
 * tokens and issue a method-locked pending challenge.
 */
export interface TwoFactorAuthBridge {
  /**
   * Issue a locked login challenge (and email OTP when method is email_otp).
   * Returns null when the user has no second factor to ask for.
   *
   * @throws AuthStoreUnavailableError when that cannot be read
   */
  beginLoginChallenge(
    userId: string,
    first: { readonly provenEmail?: string },
  ): Promise<TwoFactorRequiredOut | null>;
}

/** Shared context for auth method plugins. */
export interface ActiveGateAuthContext {
  readonly secret: string;
  readonly sessions: SessionStore;
  /** Shared identity/credential store — method plugins resolve users here. */
  readonly identities?: IdentityStore;
  readonly now?: () => number;
  /** TTLs, single-session policy and audience of `gate.auth` sessions. */
  readonly session?: Omit<SessionCrypto, "secret" | "now">;
  /** `gate.auth.scopes`: what a new session is minted with. */
  readonly liveScopes?: LiveScopes;
  /** From `gate.auth.passwordPolicy` — shared by credential method plugins. */
  readonly passwordPolicy?: PasswordPolicyOptions;
  /** From `gate.auth.password` — Bun.password cost knobs. */
  readonly password?: PasswordHashOptions;
  /** From `gate.auth.breachCheck` — optional breach checker. */
  readonly breachCheck?: BreachCheckFn;
  /** Challenge store shared by the method plugins. */
  readonly verifications?: VerificationStore;
  /** Second factors, for `twoFactor()`. */
  readonly factors?: TwoFactorStore;
  /** Passkeys, for `passkey()`. */
  readonly passkeys?: PasskeyStore;
  /** API keys of the app: a reclaim revokes the user's. */
  readonly apiKeys?: ApiKeyStore;
  /** Run when a proven email reclaims an unverified account. */
  readonly reclaim: Array<(userId: string) => Promise<void>>;
  /** Registered by `.plug(twoFactor())`. */
  twoFactor?: TwoFactorAuthBridge;
}

let active: ActiveGateAuthContext | undefined;

/**
 * Publish the app's Gate auth binding for subsequent `.plug()` method plugins.
 *
 * @param ctx - Shared auth material, or undefined to clear
 */
export function setActiveGateAuthContext(ctx: ActiveGateAuthContext | undefined): void {
  active = ctx;
}

/**
 * Read the active Gate auth context, if any.
 */
export function getActiveGateAuthContext(): ActiveGateAuthContext | undefined {
  return active;
}

/**
 * Mutate the active context in place (e.g. register `twoFactor` bridge), so
 * whoever holds it sees the change.
 *
 * @param patch - Fields to merge onto the active context
 */
export function patchActiveGateAuthContext(
  patch: Partial<ActiveGateAuthContext>,
): ActiveGateAuthContext | undefined {
  return active && Object.assign(active, patch);
}

/**
 * Drop what was added to an account before its email was proven.
 *
 * @param context - The app's auth context
 */
export function reclaimOf(
  context: ActiveGateAuthContext | undefined,
): (userId: string) => Promise<void> {
  return async (userId) => {
    if (context?.apiKeys) await revokeUserApiKeys(context.apiKeys, userId, context.now);
    for (const drop of context?.reclaim ?? []) await drop(userId);
  };
}
