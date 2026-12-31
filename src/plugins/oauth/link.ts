/**
 * Identity bridge — every successful OAuth callback routes through here; driver
 * assertions never write identities directly.
 * `IdentityError` codes map onto the typed `AuthFailed` error surface.
 */

import {
  IdentityError,
  linkAccount,
  provisionUser,
  resolveSignIn,
  type IdentityStore,
} from "../../auth/identity.ts";
import type { OAuthAssertion } from "../../drivers/oauth-types.ts";
import type { OAuthProviderId } from "./shared.ts";

/**
 * Credential provider string namespacing OAuth accounts
 * (`oke_credentials.provider = "oauth:google"` etc.).
 *
 * @param provider - Plugin provider id
 */
export function oauthCredentialProvider(provider: OAuthProviderId): string {
  return `oauth:${provider}`;
}

/** Outcome of the identity bridge. */
export interface OauthLinkResult {
  readonly userId: string;
}

/**
 * The user of a verified assertion. With `currentUserId` (the link route) the
 * provider account is added to that signed-in user, and refused when it belongs
 * to another. Without it this is a sign-in: the account's user, else a new one.
 *
 * GHSA-6g38-8j4p-j3pr defense: `emailVerified` comes verbatim from the
 * driver trust matrix (default false), and a new user is refused an email
 * another user has (`email_in_use`): nothing is linked by email match.
 *
 * @param identities - Shared identity store
 * @param provider - Provider id
 * @param assertion - Verified driver assertion
 * @param currentUserId - Authenticated subject when linking from a session
 */
export async function oauthLink(
  identities: IdentityStore,
  provider: OAuthProviderId,
  assertion: OAuthAssertion,
  currentUserId?: string,
): Promise<OauthLinkResult> {
  const method = {
    provider: oauthCredentialProvider(provider),
    providerAccountId: assertion.subject,
  };
  const email = assertion.email !== undefined ? { email: assertion.email } : {};
  if (currentUserId !== undefined) {
    const { user } = await linkAccount(identities, { ...method, ...email, userId: currentUserId });
    return { userId: user.id };
  }
  const found = await resolveSignIn(identities, method);
  if (found) return { userId: found.user.id };
  try {
    const { user } = await provisionUser(identities, {
      ...method,
      ...email,
      emailVerified: assertion.emailVerified,
      ...(assertion.name !== undefined ? { name: assertion.name } : {}),
    });
    return { userId: user.id };
  } catch (err) {
    // A second callback of the same account got here first.
    const winner = await resolveSignIn(identities, method);
    if (winner) return { userId: winner.user.id };
    throw err;
  }
}

/**
 * Map an {@link IdentityError} code onto a client-safe failure reason.
 *
 * @param err - Identity error
 */
export function identityFailureReason(err: unknown): string | undefined {
  if (err instanceof IdentityError) {
    // Enumeration hygiene: never disclose which emails exist.
    if (err.code === "email_in_use" || err.code === "email_conflict") return "email_in_use";
    if (err.code === "identity_not_found") return "invalid_credentials";
    return err.code;
  }
  return undefined;
}
