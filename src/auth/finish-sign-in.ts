/**
 * The one way a sign-in ends: the second factor if the user has one, then a
 * session carrying the scopes they hold now.
 */

import type { ActiveGateAuthContext } from "./method-context.ts";
import { issueSessionWithScopes, type SessionCrypto, type SessionStore } from "./sessions.ts";
import type { TwoFactorRequiredOut } from "./two-factor-challenge.ts";

/** Session tokens of a finished sign-in. */
export interface SignedIn {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: number;
  readonly userId: string;
}

/** What the sign-in runs against. */
export interface FinishSignInDeps {
  readonly sessions: SessionStore;
  readonly crypto: SessionCrypto;
  /** The app's Gate auth context: `gate.auth.scopes` and `twoFactor()`. */
  readonly context: ActiveGateAuthContext | undefined;
}

/**
 * Whether this sign-in asks for a second factor. `false` for a method that
 * needs none (passkey, OAuth, a new account); `provenEmail` is the address a
 * code or link just proved, so an emailed second factor to it is not asked.
 */
export type SecondFactor = false | { readonly provenEmail?: string };

/**
 * Finish a sign-in of `userId`.
 *
 * @param deps - Sessions, crypto and the app's auth context
 * @param userId - Who proved their first factor
 * @param secondFactor - Whether to ask for the second
 */
export function finishSignIn(
  deps: FinishSignInDeps,
  userId: string,
  secondFactor: false,
): Promise<SignedIn>;
export function finishSignIn(
  deps: FinishSignInDeps,
  userId: string,
  secondFactor: SecondFactor,
): Promise<SignedIn | TwoFactorRequiredOut>;
export async function finishSignIn(
  deps: FinishSignInDeps,
  userId: string,
  secondFactor: SecondFactor,
): Promise<SignedIn | TwoFactorRequiredOut> {
  if (secondFactor !== false) {
    // A store that cannot say throws: never "no second factor".
    const challenge = await deps.context?.twoFactor?.beginLoginChallenge(userId, secondFactor);
    if (challenge) return challenge;
  }
  const issued = await issueSessionWithScopes(deps.sessions, deps.crypto, {
    id: userId,
    plane: "user",
    scopes: (await deps.context?.liveScopes?.read(userId, null)) ?? [],
  });
  return {
    accessToken: issued.accessToken,
    refreshToken: issued.refreshToken,
    accessExpiresAt: issued.accessExpiresAt,
    userId,
  };
}
