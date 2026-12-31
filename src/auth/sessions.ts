/**
 * Hybrid sessions — short JWT access + revocable refresh.
 *
 * Refresh tokens rotate on every use. Presenting a previously-used refresh
 * token is reuse detection: the entire token family is revoked.
 *
 * @see docs/spec/unified-theory.md §13 · console.md §9.14
 */

import type { SqlConnection } from "../drivers/types.ts";
import { emitAuthChange, narrowTo } from "./live-scopes.ts";
import type { AuthPlane } from "./planes.ts";
import type { RefreshTokenRow, SessionRow } from "./tables.ts";

/** Default access-token TTL (14 minutes — residual validity after revoke). */
export const ACCESS_TTL_MS = 14 * 60 * 1000;

/** Default refresh-token TTL (30 days). */
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How often a session's `lastActiveAt` is written, at most. The idle timeout
 * allows this much more, so a stored time that lags never ends a session early.
 */
export const SESSION_TOUCH_INTERVAL_MS = 60_000;

/** A refresh token as looked up by hash, with the session it belongs to. */
export interface FoundRefresh {
  readonly token: RefreshTokenRow;
  readonly session: SessionRow | undefined;
}

/** One rotation: spend `usedId`, add `next`. */
export interface SessionRotation {
  /** Id of the token presented. */
  readonly usedId: string;
  /** The token that replaces it. Its session, family and tenant are the used token's. */
  readonly next: RefreshTokenRow;
  readonly at: number;
  /** Scopes the session holds from now on. */
  readonly scopes: readonly string[];
}

/**
 * Where sessions and refresh tokens live. Memory without a SQL store,
 * PostgreSQL with one; callers cannot tell which.
 */
export interface SessionStore {
  /**
   * A session by id, revoked or not. An implementation may answer from a cache
   * of at most 60 s; `fresh` reads the source.
   */
  find(
    sessionId: string,
    now: number,
    options?: { readonly fresh?: boolean },
  ): Promise<SessionRow | undefined>;
  /** A refresh token by its hash, with its session. */
  findRefresh(hash: string): Promise<FoundRefresh | undefined>;
  /**
   * Add a session and its first refresh token together.
   *
   * @returns Families revoked because `single` allows one session per principal
   */
  issue(
    session: SessionRow,
    token: RefreshTokenRow,
    options: { readonly single?: boolean; readonly accessTtlMs: number },
  ): Promise<readonly string[]>;
  /**
   * Spend an unused token and add its successor, atomically.
   *
   * @returns False when the token was already used or revoked, or the session
   *   was revoked: nothing is written
   */
  rotate(rotation: SessionRotation): Promise<boolean>;
  /** Record activity, at most once per {@link SESSION_TOUCH_INTERVAL_MS}. */
  touch(sessionId: string, at: number): Promise<void>;
  /** Revoke every session and token of a family. */
  revokeFamily(familyId: string, at: number): Promise<void>;
  /** Revoke every session of a principal; returns the families revoked. */
  revokePrincipal(plane: AuthPlane, principalId: string, at: number): Promise<readonly string[]>;
  /**
   * Revoke a tenant's sessions, of one user or of all; returns the families
   * revoked. With `within`, a SQL store writes on that transaction.
   */
  revokeTenant(
    tenantId: string,
    userId: string | undefined,
    at: number,
    within?: SqlConnection,
  ): Promise<readonly string[]>;
  /** Every row, for the Console's table browser and tests. Never on a request path. */
  list(): Promise<{
    readonly sessions: readonly SessionRow[];
    readonly refresh: readonly RefreshTokenRow[];
  }>;
}

/**
 * The store could not answer. A request that meets it is an outage (503), never
 * a sign-out.
 */
export class AuthStoreUnavailableError extends Error {
  /** @param cause - What the database said */
  constructor(cause: unknown) {
    super("auth store unavailable", { cause });
    this.name = "AuthStoreUnavailableError";
  }
}

/** Issued session bundle. */
export interface IssuedSession {
  readonly session: SessionRow;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly accessExpiresAt: number;
}

/** Access-token claims (unsigned JSON for the builtin path; HMAC below). */
export interface AccessClaims {
  readonly sub: string;
  readonly plane: AuthPlane;
  readonly sid: string;
  readonly scopes: string[];
  readonly iat: number;
  readonly exp: number;
  /**
   * Intended audience (`oke-console` · `oke-mcp` · `oke-app`).
   * Validated when the verifier supplies {@link VerifyAccessOptions.audience}.
   */
  readonly aud?: string;
  /**
   * Active tenant for this access token (request-scoped).
   * Never stored on the session row — switching issues a new token pair.
   */
  readonly tid?: string;
}

/** Options for {@link createSessionStore}. */
export interface SessionCrypto {
  /** HMAC secret for access tokens. */
  readonly secret: string;
  readonly now?: () => number;
  readonly accessTtlMs?: number;
  readonly refreshTtlMs?: number;
  /**
   * Idle timeout — reject refresh when `now - lastActiveAt > idleTtlMs`.
   * Opt-in (undefined = disabled).
   */
  readonly idleTtlMs?: number;
  /**
   * Absolute lifetime from `session.createdAt` (hard stop even if refresh would extend).
   * Opt-in; when set should be ≤ refreshTtlMs.
   */
  readonly absoluteTtlMs?: number;
  /**
   * When true, issuing a session revokes other active families for the same principal.
   * Opt-in (default false).
   */
  readonly singleSessionPerUser?: boolean;
  /**
   * Audience stamped on issued access tokens.
   * MCP tokens must use `"oke-mcp"` (console §10.3 — never accept another aud).
   */
  readonly audience?: string;
}

/** Options for {@link verifyAccess}. */
export interface VerifyAccessOptions {
  /** Clock (defaults to `Date.now`). */
  readonly now?: () => number;
  /**
   * When set, the token's `aud` must match exactly.
   * Tokens minted for another audience (or missing `aud`) are rejected.
   */
  readonly audience?: string;
}

/**
 * Create an empty in-memory session store (tests, apps with no SQL store).
 */
export function createSessionStore(): SessionStore {
  const sessions = new Map<string, SessionRow>();
  const refresh = new Map<string, RefreshTokenRow>();
  const copy = (row: SessionRow): SessionRow => ({ ...row, scopes: [...row.scopes] });
  const revoke = (families: ReadonlySet<string>, at: number): readonly string[] => {
    for (const row of sessions.values()) {
      if (families.has(row.familyId)) row.revokedAt ??= at;
    }
    for (const token of refresh.values()) {
      if (families.has(token.familyId)) token.revokedAt ??= at;
    }
    return [...families];
  };
  const principalFamilies = (plane: AuthPlane, principalId: string): Set<string> => {
    const families = new Set<string>();
    for (const row of sessions.values()) {
      if (row.plane === plane && row.principalId === principalId && row.revokedAt === null) {
        families.add(row.familyId);
      }
    }
    return families;
  };
  return {
    async find(sessionId) {
      const row = sessions.get(sessionId);
      return row === undefined ? undefined : copy(row);
    },
    async findRefresh(hash) {
      for (const token of refresh.values()) {
        if (token.hash !== hash) continue;
        const row = sessions.get(token.sessionId);
        return { token: { ...token }, session: row === undefined ? undefined : copy(row) };
      }
      return undefined;
    },
    async issue(session, token, options) {
      const revoked = options.single
        ? revoke(principalFamilies(session.plane, session.principalId), session.createdAt)
        : [];
      // Expired rows go, as the SQL store deletes them.
      const horizon = session.createdAt - Math.max(options.accessTtlMs, ACCESS_TTL_MS);
      for (const [id, row] of sessions) {
        if (row.expiresAt > horizon) continue;
        sessions.delete(id);
        for (const [tokenId, t] of refresh) if (t.sessionId === id) refresh.delete(tokenId);
      }
      sessions.set(session.id, copy(session));
      refresh.set(token.id, { ...token });
      return revoked;
    },
    async rotate({ usedId, next, at, scopes }) {
      const used = refresh.get(usedId);
      if (!used || used.usedAt !== null || used.revokedAt !== null) return false;
      const session = sessions.get(used.sessionId);
      if (!session || session.revokedAt !== null) return false;
      used.usedAt = at;
      used.revokedAt = at;
      session.lastActiveAt = at;
      session.scopes = [...scopes];
      refresh.set(next.id, { ...next });
      return true;
    },
    async touch(sessionId, at) {
      const row = sessions.get(sessionId);
      if (row && at - row.lastActiveAt >= SESSION_TOUCH_INTERVAL_MS) row.lastActiveAt = at;
    },
    async revokeFamily(familyId, at) {
      revoke(new Set([familyId]), at);
    },
    async revokePrincipal(plane, principalId, at) {
      return revoke(principalFamilies(plane, principalId), at);
    },
    async revokeTenant(tenantId, userId, at) {
      const families = new Set<string>();
      for (const token of refresh.values()) {
        if (token.tid !== tenantId) continue;
        const session = sessions.get(token.sessionId);
        if (session === undefined) continue;
        if (userId === undefined || session.principalId === userId) families.add(token.familyId);
      }
      return revoke(families, at);
    },
    async list() {
      return {
        sessions: [...sessions.values()].map(copy),
        refresh: [...refresh.values()].map((t) => ({ ...t })),
      };
    },
  };
}

/**
 * Issue a hybrid session for a principal.
 *
 * @param store - Session store
 * @param crypto - Signing + TTLs
 * @param principal - Subject
 */
export async function issueSession(
  store: SessionStore,
  crypto: SessionCrypto,
  principal: {
    readonly id: string;
    readonly plane: AuthPlane;
    readonly scopes: Iterable<string>;
    /** Optional tenant claim (not stored on the session row). */
    readonly tenantId?: string | null;
  },
): Promise<IssuedSession> {
  const now = crypto.now ?? (() => Date.now());
  const t = now();
  const accessTtl = crypto.accessTtlMs ?? ACCESS_TTL_MS;
  const refreshTtl = crypto.refreshTtlMs ?? REFRESH_TTL_MS;
  const absoluteCap =
    crypto.absoluteTtlMs !== undefined ? Math.min(refreshTtl, crypto.absoluteTtlMs) : refreshTtl;
  const sessionId = cryptoRandomId();
  const familyId = cryptoRandomId();

  const session: SessionRow = {
    id: sessionId,
    plane: principal.plane,
    principalId: principal.id,
    familyId,
    revokedAt: null,
    createdAt: t,
    expiresAt: t + absoluteCap,
    lastActiveAt: t,
    scopes: [...principal.scopes],
    ...(crypto.audience !== undefined ? { audience: crypto.audience } : {}),
  };

  const refreshRaw = `rt_${cryptoRandomId()}`;
  const tid = principal.tenantId ?? undefined;
  const refreshRow: RefreshTokenRow = {
    id: cryptoRandomId(),
    sessionId,
    familyId,
    hash: await hashSessionToken(refreshRaw),
    expiresAt: t + refreshTtl,
    usedAt: null,
    revokedAt: null,
    ...(tid !== undefined && tid !== "" ? { tid } : {}),
  };
  const revoked = await store.issue(session, refreshRow, {
    single: crypto.singleSessionPerUser === true,
    accessTtlMs: accessTtl,
  });
  for (const family of revoked) emitAuthChange({ kind: "session", familyId: family });

  const accessExpiresAt = t + accessTtl;
  const accessToken = await signAccess(crypto.secret, {
    sub: principal.id,
    plane: principal.plane,
    sid: sessionId,
    scopes: [...principal.scopes],
    iat: t,
    exp: accessExpiresAt,
    ...(crypto.audience !== undefined ? { aud: crypto.audience } : {}),
    ...(tid !== undefined && tid !== "" ? { tid } : {}),
  });

  return { session, accessToken, refreshToken: refreshRaw, accessExpiresAt };
}

/** What refresh asks the scope source, so a refresh never re-mints a lost scope. */
export interface RotateRefreshOptions {
  /**
   * Scopes the user holds now. The session keeps those it already had that
   * they still cover; nothing is added.
   */
  readonly liveScopes?: (userId: string, tenantId: string | null) => Promise<readonly string[]>;
}

/**
 * Rotate a refresh token. Reuse of an already-used token revokes the family.
 *
 * @param store - Session store
 * @param crypto - Signing + TTLs
 * @param refreshToken - Raw refresh token
 * @param options - Live scope source
 */
export async function rotateRefresh(
  store: SessionStore,
  crypto: SessionCrypto,
  refreshToken: string,
  options: RotateRefreshOptions = {},
): Promise<IssuedSession> {
  const now = crypto.now ?? (() => Date.now());
  const t = now();
  const found = await store.findRefresh(await hashSessionToken(refreshToken));

  if (!found) {
    throw new SessionError("unknown refresh token");
  }
  const { token: existing, session } = found;

  const reused = async (): Promise<never> => {
    await revokeFamily(store, existing.familyId, t);
    throw new SessionError("refresh token reuse detected; family revoked");
  };
  // Reuse detection: token already consumed → revoke family.
  if (existing.usedAt !== null || existing.revokedAt !== null) return reused();

  if (!session || session.revokedAt !== null) {
    throw new SessionError("session revoked");
  }
  if (existing.expiresAt <= t || session.expiresAt <= t) {
    throw new SessionError("refresh token expired");
  }
  if (crypto.absoluteTtlMs !== undefined && session.createdAt + crypto.absoluteTtlMs <= t) {
    throw new SessionError("session absolute lifetime exceeded");
  }
  if (
    crypto.idleTtlMs !== undefined &&
    session.lastActiveAt + crypto.idleTtlMs + SESSION_TOUCH_INTERVAL_MS <= t
  ) {
    throw new SessionError("session idle timeout exceeded");
  }

  let scopes: readonly string[] = session.scopes;
  if (options.liveScopes !== undefined && session.plane === "user") {
    const live = await options.liveScopes(session.principalId, existing.tid ?? null);
    // Never re-mint a scope the user no longer holds (or one the session never had).
    scopes = narrowTo(session.scopes, live);
  }

  const accessTtl = crypto.accessTtlMs ?? ACCESS_TTL_MS;
  const refreshTtl = crypto.refreshTtlMs ?? REFRESH_TTL_MS;

  const newRefreshRaw = `rt_${cryptoRandomId()}`;
  const rotatedTid = existing.tid;
  const newRefresh: RefreshTokenRow = {
    id: cryptoRandomId(),
    sessionId: session.id,
    familyId: existing.familyId,
    hash: await hashSessionToken(newRefreshRaw),
    expiresAt: t + refreshTtl,
    usedAt: null,
    revokedAt: null,
    ...(rotatedTid !== undefined && rotatedTid !== null && rotatedTid !== ""
      ? { tid: rotatedTid }
      : {}),
  };
  // One winner: a second use of the same token, here or on another instance, is reuse.
  if (!(await store.rotate({ usedId: existing.id, next: newRefresh, at: t, scopes }))) {
    return reused();
  }
  session.lastActiveAt = t;
  session.scopes = [...scopes];

  const accessExpiresAt = t + accessTtl;
  const accessToken = await signAccess(crypto.secret, {
    sub: session.principalId,
    plane: session.plane,
    sid: session.id,
    scopes: session.scopes,
    iat: t,
    exp: accessExpiresAt,
    ...(session.audience !== undefined ? { aud: session.audience } : {}),
    ...(rotatedTid !== undefined && rotatedTid !== null && rotatedTid !== ""
      ? { tid: rotatedTid }
      : {}),
  });

  return {
    session,
    accessToken,
    refreshToken: newRefreshRaw,
    accessExpiresAt,
  };
}

/**
 * Issue a session with scopes (and optional audience) on the session row.
 *
 * @param store - Session store
 * @param crypto - Crypto
 * @param principal - Subject + scopes
 */
export async function issueSessionWithScopes(
  store: SessionStore,
  crypto: SessionCrypto,
  principal: {
    readonly id: string;
    readonly plane: AuthPlane;
    readonly scopes: Iterable<string>;
    readonly tenantId?: string | null;
  },
): Promise<IssuedSession> {
  return issueSession(store, crypto, principal);
}

/**
 * Verify an access token; rejects revoked sessions and wrong audiences.
 *
 * The third argument may be a clock function (legacy) or
 * {@link VerifyAccessOptions}. Prefer the options form when validating
 * audience (console §10.3 — never accept a token minted for another surface).
 *
 * @param store - Session store
 * @param secret - HMAC secret
 * @param token - Access token
 * @param nowOrOptions - Clock, or options including expected audience
 */
export async function verifyAccess(
  store: SessionStore,
  secret: string,
  token: string,
  nowOrOptions: (() => number) | VerifyAccessOptions = () => Date.now(),
): Promise<AccessClaims> {
  const options: VerifyAccessOptions =
    typeof nowOrOptions === "function" ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? (() => Date.now());
  const claims = await verifyAccessSignature(secret, token);
  if (claims.exp <= now()) {
    throw new SessionError("access token expired");
  }
  if (options.audience !== undefined) {
    if (claims.aud !== options.audience) {
      throw new SessionError(`access token audience mismatch: expected ${options.audience}`);
    }
  }
  const at = now();
  const session = await store.find(claims.sid, at);
  if (!session || session.revokedAt !== null) {
    throw new SessionError("session revoked");
  }
  // Per-request: session must still belong to the token subject.
  if (session.principalId !== claims.sub) {
    throw new SessionError("session does not belong to requester");
  }
  // Touch the idle clock. Not awaited: a request never waits for this write.
  if (at - session.lastActiveAt >= SESSION_TOUCH_INTERVAL_MS) {
    void store.touch(claims.sid, at).catch(() => undefined);
  }
  return claims;
}

/**
 * Revoke an entire refresh-token family (reuse detection / logout).
 *
 * @param store - Session store
 * @param familyId - Family id
 * @param at - Timestamp
 */
export async function revokeFamily(
  store: SessionStore,
  familyId: string,
  at: number = Date.now(),
): Promise<void> {
  await store.revokeFamily(familyId, at);
  emitAuthChange({ kind: "session", familyId });
}

/**
 * Revoke all active sessions for a principal ("revoke all").
 *
 * @param store - Session store
 * @param plane - Auth plane
 * @param principalId - Subject id
 * @param at - Timestamp
 */
export async function revokePrincipalSessions(
  store: SessionStore,
  plane: AuthPlane,
  principalId: string,
  at: number = Date.now(),
): Promise<void> {
  for (const familyId of await store.revokePrincipal(plane, principalId, at)) {
    emitAuthChange({ kind: "session", familyId });
  }
}

/**
 * End the sessions a user holds in one tenant (the user was removed from it).
 * Without a user, ends every session of the tenant (the tenant was deleted).
 * Sessions the user holds in other tenants are untouched.
 *
 * @param store - Session store
 * @param tenantId - Tenant id
 * @param userId - Removed member, or all members when omitted
 * @param at - Timestamp
 */
export async function revokeTenantSessions(
  store: SessionStore,
  tenantId: string,
  userId?: string,
  at: number = Date.now(),
): Promise<void> {
  for (const familyId of await store.revokeTenant(tenantId, userId, at)) {
    emitAuthChange({ kind: "session", familyId });
  }
}

/** Session / token error. */
export class SessionError extends Error {
  /** @param message - Diagnostic */
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

/** Compact JWS algorithm for session access tokens (HMAC-SHA256). */
const ACCESS_TOKEN_ALG = "HS256" as const;

/**
 * SHA-256 hex of a refresh token: what the store holds instead of it.
 *
 * @param raw - Raw token
 */
export async function hashSessionToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cryptoRandomId(): string {
  // Refresh / opaque session secrets — not application ids (those use OKID).
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signAccess(secret: string, claims: AccessClaims): Promise<string> {
  const header = b64url(JSON.stringify({ alg: ACCESS_TOKEN_ALG, typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const data = `${header}.${payload}`;
  const sig = await hmac(secret, data);
  return `${data}.${sig}`;
}

async function verifyAccessSignature(secret: string, token: string): Promise<AccessClaims> {
  const parts = token.split(".");
  // JWS compact = 3 parts; JWE compact = 5 — reject anything else before crypto.
  if (parts.length !== 3) throw new SessionError("malformed access token");
  const [headerPart, payload, sig] = parts as [string, string, string];
  let header: { alg?: string };
  try {
    header = JSON.parse(b64urlDecode(headerPart)) as { alg?: string };
  } catch {
    throw new SessionError("malformed access token header");
  }
  if (header.alg !== ACCESS_TOKEN_ALG) {
    throw new SessionError("unsupported access token alg");
  }
  const data = `${headerPart}.${payload}`;
  const expected = await hmac(secret, data);
  if (sig !== expected) throw new SessionError("invalid access token signature");
  return JSON.parse(b64urlDecode(payload)) as AccessClaims;
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64urlBytes(new Uint8Array(sig));
}

function b64url(s: string): string {
  return b64urlBytes(new TextEncoder().encode(s));
}

function b64urlBytes(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(s: string): string {
  const padded = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  return atob(padded + pad);
}
