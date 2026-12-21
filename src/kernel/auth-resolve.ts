/**
 * Bearer → principal resolution via the builtin hybrid session path.
 *
 * Production HTTP requests must call {@link verifyAccess} (HMAC signature,
 * expiry, session not revoked). Test-harness principal injection is gated
 * separately in the pipeline (`allowTestPrincipals`).
 */

import { authenticateApiKey, clientIpFromRequest, type ApiKeyStore } from "../auth/api-keys.ts";
import { narrowTo, type LiveScopes } from "../auth/live-scopes.ts";
import type { OAuthResourceBinding } from "../auth/oauth-as/binding.ts";
import type { ApiKeyRow } from "../auth/tables.ts";
import {
  createSessionStore,
  verifyAccess,
  type AccessClaims,
  type SessionStore,
} from "../auth/sessions.ts";
import type { ResolvedPrincipal } from "./pipeline.ts";

/** Auth binding for the request pipeline. */
export interface AppAuthBinding {
  /** HMAC secret for access tokens. */
  readonly secret: string;
  /** Session store (revocation checks). Created when omitted. */
  readonly sessions: SessionStore;
  /** Injectable clock (tests / frozen harness). */
  readonly now: () => number;
  /**
   * Live scope source (`gate.auth.scopes`), read per request through a 60 s
   * cache. Without it a session keeps the scopes it was minted with.
   */
  readonly liveScopes?: LiveScopes;
  /** Authorization Server whose access tokens this app accepts. */
  readonly oauth?: OAuthResourceBinding;
}

/** Options for {@link createAppAuthBinding}. */
export interface CreateAppAuthBindingOptions {
  readonly secret: string;
  readonly sessions?: SessionStore;
  readonly now?: () => number;
  readonly liveScopes?: LiveScopes;
  readonly oauth?: OAuthResourceBinding;
}

/**
 * Create an auth binding that verifies Bearer tokens cryptographically.
 *
 * @param options - Secret + optional session store / clock
 */
export function createAppAuthBinding(options: CreateAppAuthBindingOptions): AppAuthBinding {
  return {
    secret: options.secret,
    sessions: options.sessions ?? createSessionStore(),
    now: options.now ?? (() => Date.now()),
    ...(options.liveScopes !== undefined ? { liveScopes: options.liveScopes } : {}),
    ...(options.oauth !== undefined ? { oauth: options.oauth } : {}),
  };
}

/**
 * Verify a Bearer access token and map claims to a {@link ResolvedPrincipal}.
 * Throws {@link import("../auth/sessions.ts").SessionError} on forge / expiry / revoke.
 *
 * @param auth - App auth binding
 * @param token - Raw Bearer token (no `Bearer ` prefix)
 */
export async function verifyBearerToken(
  auth: AppAuthBinding,
  token: string,
): Promise<ResolvedPrincipal> {
  const claims = await verifyAccess(auth.sessions, auth.secret, token, auth.now);
  const principal = claimsToPrincipal(claims);
  if (auth.liveScopes === undefined || claims.plane !== "user") return principal;
  // The session keeps what it was minted with, minus what the user has lost since.
  const live = await auth.liveScopes.ofUser(claims.sub, claims.tid ?? null, claims.sid);
  return { ...principal, scopes: narrowTo(claims.scopes, live) };
}

/**
 * Verify an OAuth access token and map it to the user it was issued for,
 * narrowed to the token's granted scopes and never wider than the user holds now.
 *
 * @param auth - Binding with `oauth`
 * @param token - Raw token
 * @param request - Request (DPoP proof)
 */
export async function verifyOAuthBearer(
  auth: AppAuthBinding,
  token: string,
  request?: Request,
): Promise<ResolvedPrincipal> {
  const oauth = auth.oauth;
  if (oauth === undefined) throw new Error("oauth: no Authorization Server bound");
  const { verifyOAuthAccessToken } = await import("../auth/oauth-as/resource.ts");
  const verified = await verifyOAuthAccessToken(token, {
    stores: oauth.stores,
    resource: oauth.resource,
    now: auth.now,
    ...(request !== undefined ? { request } : {}),
  });
  // Without a scope source the user's current scopes are unknown: hold none.
  const live =
    auth.liveScopes !== undefined
      ? await auth.liveScopes.ofUser(verified.userId, null, `oauth:${verified.tokenId}`)
      : [];
  return {
    plane: "user",
    userId: verified.userId,
    scopes: narrowTo(verified.scopes, live),
    ceiling: verified.scopes,
    verified: true,
  };
}

/**
 * Map access-token claims to the pipeline principal shape.
 *
 * A cryptographically valid access token implies an authenticated principal;
 * `verified` is set so policy gates like `member` accept the session.
 *
 * @param claims - Verified claims
 */
export function claimsToPrincipal(claims: AccessClaims): ResolvedPrincipal {
  if (claims.plane === "operator") {
    return {
      plane: "operator",
      operatorId: claims.sub,
      userId: null,
      scopes: claims.scopes,
      verified: true,
    };
  }
  return {
    plane: "user",
    userId: claims.sub,
    scopes: claims.scopes,
    verified: true,
    ...(claims.tid !== undefined ? { tenantId: claims.tid } : {}),
  };
}

/**
 * Map an authenticated API key row to the pipeline principal shape.
 *
 * The key is its own principal (`service:<key id>`, the key's own scopes).
 * `userId` / `operatorId` stay the creator for ownership and the audit trail;
 * the Principal carries the creator as `actor`, and the creator's tenant roles
 * are never added to the key.
 *
 * @param row - Authenticated key
 */
export function apiKeyRowToPrincipal(row: ApiKeyRow): ResolvedPrincipal {
  if (row.plane === "operator") {
    return {
      plane: "operator",
      operatorId: row.creatorId,
      userId: null,
      scopes: row.scopes,
      verified: true,
      apiKeyId: row.id,
      ...(row.tenantId !== undefined ? { tenantId: row.tenantId } : {}),
    };
  }
  return {
    plane: "user",
    userId: row.creatorId,
    scopes: row.scopes,
    verified: true,
    apiKeyId: row.id,
    ...(row.tenantId !== undefined ? { tenantId: row.tenantId } : {}),
  };
}

/**
 * Verify a Bearer token as a session JWT, then as an OAuth access token or an
 * API key when one is bound.
 *
 * @param auth - Session binding
 * @param token - Raw Bearer token
 * @param apiKeys - Optional key store
 * @param request - Incoming request (allowlist IP is read here, not in `oke()`)
 */
export async function verifyBearerOrApiKey(
  auth: AppAuthBinding,
  token: string,
  apiKeys?: ApiKeyStore,
  request?: Request,
): Promise<ResolvedPrincipal> {
  try {
    return await verifyBearerToken(auth, token);
  } catch (err) {
    // An AS access token is a JWT; a key secret is `oke_…` and never is.
    if (auth.oauth !== undefined && token.split(".").length === 3) {
      try {
        return await verifyOAuthBearer(auth, token, request);
      } catch {
        throw err;
      }
    }
    if (apiKeys) {
      const ip = request ? clientIpFromRequest(request) : undefined;
      const row = await authenticateApiKey(apiKeys, token, { now: auth.now, ip });
      if (row) return apiKeyRowToPrincipal(row);
    }
    throw err;
  }
}
