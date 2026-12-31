/**
 * Bearer → principal resolution via the builtin hybrid session path.
 *
 * Production HTTP requests must call {@link verifyAccess} (HMAC signature,
 * expiry, session not revoked). Test-harness principal injection is gated
 * separately in the pipeline (`allowTestPrincipals`).
 */

import { authenticateApiKey, clientIpFromRequest, type ApiKeyStore } from "../auth/api-keys.ts";
import {
  narrowTo,
  onAuthChange,
  SCOPE_CACHE_TTL_MS,
  type AuthChange,
  type LiveScopes,
} from "../auth/live-scopes.ts";
import type { OAuthResourceBinding, PluginOAuthResource } from "../auth/oauth-as/binding.ts";
import type { ApiKeyRow } from "../auth/tables.ts";
import {
  createSessionStore,
  SessionError,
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
  readonly oauth?: OAuthResourceBinding | PluginOAuthResource;
}

/** How long a verified credential stays good, for work that outlives its request. */
interface Lease {
  /** Epoch ms the credential expires, or `null` when it has no expiry. */
  readonly expiresAt: number | null;
  /** False once revoked, or once the holder lost a scope it had. */
  valid(): boolean | Promise<boolean>;
}

/** Leases of the principals this module verified. */
const leases = new WeakMap<ResolvedPrincipal, Lease>();

/**
 * Watch a verified principal: `end` runs once when its credential expires or is
 * revoked. Changes made in this process are seen at once; another process's are
 * seen at the next check, at most {@link SCOPE_CACHE_TTL_MS} later.
 *
 * @param principal - What {@link verifyBearerOrApiKey} returned
 * @param now - Clock the credential was verified with
 * @param end - Called at most once
 * @returns Stop watching
 */
export function watchPrincipal(
  principal: ResolvedPrincipal,
  now: () => number,
  end: () => void,
): () => void {
  const lease = leases.get(principal);
  if (lease === undefined) return () => {};
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    done = true;
    clearTimeout(timer);
    unlisten();
  };
  const finish = (): void => {
    if (done) return;
    stop();
    end();
  };
  const check = (): void => {
    if (done) return;
    clearTimeout(timer);
    if (lease.expiresAt !== null && lease.expiresAt <= now()) return finish();
    const left = lease.expiresAt === null ? SCOPE_CACHE_TTL_MS : lease.expiresAt - now();
    timer = setTimeout(check, Math.min(left, SCOPE_CACHE_TTL_MS));
    const valid = lease.valid();
    if (valid === false) finish();
    // A source that cannot answer is not a yes.
    else if (valid !== true) void valid.then((ok) => ok || finish(), finish);
  };
  const unlisten = onAuthChange((change) => {
    // A membership change of this holder ends the work: the gates answer again.
    if (change.kind !== "membership") check();
    else if (concerns(change, principal)) finish();
  });
  check();
  return stop;
}

function holds(now: readonly string[], had: Iterable<string>): boolean {
  const current = new Set(now);
  return [...had].every((scope) => current.has(scope));
}

function concerns(
  change: Extract<AuthChange, { kind: "membership" }>,
  principal: ResolvedPrincipal,
): boolean {
  if (change.userId !== undefined) return change.userId === principal.userId;
  return principal.tenantId == null || principal.tenantId === change.tenantId;
}

/** Options for {@link createAppAuthBinding}. */
export interface CreateAppAuthBindingOptions {
  readonly secret: string;
  readonly sessions?: SessionStore;
  readonly now?: () => number;
  readonly liveScopes?: LiveScopes;
  readonly oauth?: OAuthResourceBinding | PluginOAuthResource;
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
  let principal = claimsToPrincipal(claims);
  const { liveScopes } = auth;
  const user = claims.plane === "user" ? liveScopes : undefined;
  // The session keeps what it was minted with, minus what the user has lost since.
  const current = async (): Promise<string[]> =>
    user === undefined
      ? [...claims.scopes]
      : narrowTo(claims.scopes, await user.ofUser(claims.sub, claims.tid ?? null, claims.sid));
  if (user !== undefined) principal = { ...principal, scopes: await current() };
  const held = [...(principal.scopes ?? [])];
  const session = await auth.sessions.find(claims.sid, auth.now());
  leases.set(principal, {
    expiresAt: Math.min(claims.exp, session?.expiresAt ?? claims.exp),
    valid: async () => {
      // Fresh: the check runs once a minute, so a cached row could double the delay.
      const row = await auth.sessions.find(claims.sid, auth.now(), { fresh: true });
      if (!row || row.revokedAt !== null || row.principalId !== claims.sub) return false;
      return user === undefined ? true : holds(await current(), held);
    },
  });
  return principal;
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
  const bound = auth.oauth;
  if (bound === undefined) throw new Error("oauth: no Authorization Server bound");
  const oauth = "load" in bound ? await bound.load() : bound;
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
  const principal: ResolvedPrincipal = {
    plane: "user",
    userId: verified.userId,
    scopes: narrowTo(verified.scopes, live),
    ceiling: verified.scopes,
    verified: true,
  };
  const held = [...(principal.scopes ?? [])];
  // The token row decides revocation. The DPoP proof was for the opening request only.
  leases.set(principal, {
    expiresAt: verified.expiresAt,
    valid: async () => {
      const row = await oauth.stores.findAccess(verified.tokenId, auth.now?.() ?? Date.now(), {
        fresh: true,
      });
      if (row === undefined || row.revokedAt !== null) return false;
      if (auth.liveScopes === undefined) return true;
      const scopes = await auth.liveScopes.ofUser(
        verified.userId,
        null,
        `oauth:${verified.tokenId}`,
      );
      return holds(narrowTo(verified.scopes, scopes), held);
    },
  });
  return principal;
}

/** Lease of an API key: revoked, expired, rotated, or narrowed ends it. */
function leaseApiKey(store: ApiKeyStore, row: ApiKeyRow, principal: ResolvedPrincipal): void {
  const { hash } = row;
  const held = [...row.scopes];
  const still = (): boolean => {
    const current = store.keys.get(row.id);
    return (
      current !== undefined &&
      current.revokedAt === null &&
      current.hash === hash &&
      holds(current.scopes, held)
    );
  };
  leases.set(principal, {
    expiresAt: row.expiresAt,
    valid: () => {
      // Another process may have revoked it: re-read the durable table once a cache lifetime.
      const stale =
        store.reload !== undefined &&
        Date.now() - (store.reloadedAt ?? -Infinity) >= SCOPE_CACHE_TTL_MS;
      if (!stale) return still();
      store.reloadedAt = Date.now();
      return Promise.resolve(store.reload!()).then(still, still);
    },
  });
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
 * are never added to the key. A key of a tenant holds a scope its maker had
 * only from that role while the role gives it (`keyOwnScopes`).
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
    ...(row.tenantId ? { tenantId: row.tenantId, keyOwnScopes: row.creatorScopes } : {}),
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
    // Only a refused token is tried as something else; an outage stays an outage.
    if (!(err instanceof SessionError)) throw err;
    // An AS access token is a JWT; a key secret is `oke_…` and never is.
    if (auth.oauth !== undefined && token.split(".").length === 3) {
      try {
        return await verifyOAuthBearer(auth, token, request);
      } catch (refused) {
        // Only a refused token is a 401: a database that cannot answer is not.
        if ((refused as Error).name !== "OAuthError") throw refused;
        throw err;
      }
    }
    if (apiKeys) {
      const ip = request ? clientIpFromRequest(request) : undefined;
      const row = await authenticateApiKey(apiKeys, token, { now: auth.now, ip });
      if (row) {
        const principal = apiKeyRowToPrincipal(row);
        leaseApiKey(apiKeys, row, principal);
        return principal;
      }
    }
    throw err;
  }
}
