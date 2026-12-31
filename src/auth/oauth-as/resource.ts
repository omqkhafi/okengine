/**
 * Resource side of the OAuth Authorization Server: turn an access token the
 * AS issued into the user it was issued for and the scopes it was granted.
 *
 * The token is a signed JWT, but the signature is not the whole answer. The
 * row in `oke_oauth_access_tokens` decides revocation, and the DPoP proof
 * decides who may present it.
 */

import {
  jwkThumbprint,
  verifyDpopProof,
  verifySignedJwt,
  type OAuthAccessClaims,
} from "./crypto.ts";
import { OAuthError } from "./errors.ts";
import type { AsStore } from "./store.ts";

/** What a verified access token stands for. */
export interface VerifiedOAuthToken {
  /** The user the token was issued for. */
  readonly userId: string;
  readonly clientId: string;
  /** Scopes the user consented to for this token. */
  readonly scopes: readonly string[];
  /** Token id (`jti`). */
  readonly tokenId: string;
  /** Epoch ms the token expires. */
  readonly expiresAt: number;
}

/** Options for {@link verifyOAuthAccessToken}. */
export interface VerifyOAuthAccessTokenOptions {
  readonly stores: Pick<AsStore, "publicKey" | "findAccess">;
  /** Canonical resource URI. The token's `aud` must equal it exactly. */
  readonly resource: string;
  readonly now?: () => number;
  /** The request carrying the token (DPoP method, URL, proof). */
  readonly request?: Request;
}

/**
 * Verify an AS access token on a resource request.
 *
 * @param token - Raw token (after `Bearer ` or `DPoP `)
 * @param options - Stores, resource, clock, request
 * @throws OAuthError `invalid_token` when it is forged, expired, revoked, for another resource, or presented without the key it is bound to
 * @throws AuthStoreUnavailableError when the database cannot answer
 */
export async function verifyOAuthAccessToken(
  token: string,
  options: VerifyOAuthAccessTokenOptions,
): Promise<VerifiedOAuthToken> {
  const now = (options.now ?? (() => Date.now()))();
  const claims = await verifySignedJwt<OAuthAccessClaims>(
    (kid) => options.stores.publicKey(kid, now),
    token,
  );
  if (typeof claims?.exp !== "number" || claims.exp * 1000 <= now) {
    throw new OAuthError("invalid_token", "access token expired");
  }
  if (claims.aud !== options.resource) {
    throw new OAuthError("invalid_token", "access token is for another resource");
  }
  const row = await options.stores.findAccess(claims.jti, now);
  if (row === undefined || row.revokedAt !== null || row.expiresAt <= now) {
    throw new OAuthError("invalid_token", "access token revoked");
  }
  if (row.userId !== claims.sub || row.clientId !== claims.client_id) {
    throw new OAuthError("invalid_token", "access token does not match its record");
  }
  if (row.jkt !== null || claims.cnf?.jkt !== undefined) {
    const proof = options.request?.headers.get("dpop");
    if (!options.request || !proof) {
      throw new OAuthError("invalid_token", "DPoP proof required");
    }
    const jwk = await verifyDpopProof(proof, {
      htm: options.request.method,
      // Behind a proxy the app sees another host than the client signed.
      htu: `${new URL(options.resource).origin}${new URL(options.request.url).pathname}`,
      now,
      accessToken: token,
    });
    const jkt = await jwkThumbprint(jwk);
    if (jkt !== (row.jkt ?? claims.cnf?.jkt) || jkt !== claims.cnf?.jkt) {
      throw new OAuthError("invalid_token", "token is bound to another key");
    }
  }
  return {
    userId: claims.sub,
    clientId: claims.client_id,
    scopes: [...row.scope],
    tokenId: claims.jti,
    expiresAt: row.expiresAt,
  };
}
