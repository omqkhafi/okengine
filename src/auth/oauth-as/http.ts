/**
 * Authorization Server HTTP surface — hand-rolled OAuth 2.1 endpoints on
 * the app plane (6530), served through the plugin edge handler so no kernel
 * routing changes are needed.
 *
 * Endpoints (fixed paths):
 * - `GET /.well-known/oauth-authorization-server` (RFC 8414)
 * - `GET /.well-known/oauth-protected-resource`   (RFC 9728)
 * - `GET /oauth/authorize`                        (302 to app consent UI or code redirect)
 * - `POST /oauth/token`                           (authorization_code | refresh_token, DPoP required)
 * - `GET /oauth/jwks`                             (public key set)
 *
 * Security posture (locked decisions):
 * - CIMD client resolution only — no DCR
 * - PKCE S256 mandatory; `resource` (RFC 8707) required on every request
 *   and validated against the configured canonical resource URI
 * - DPoP required on every token grant; issued access tokens carry `cnf.jkt`
 * - Exact `redirect_uri` membership against the fetched metadata
 * - Codes and refresh tokens are used once, atomically, and hashed at rest
 * - Every redirect is built from `issuer`, so a TLS proxy changes nothing
 * - A database that cannot answer is 503, never a refused credential
 */

import { AuthStoreUnavailableError } from "../sessions.ts";
import {
  DPOP_ALG,
  OAUTH_ACCESS_TTL_MS,
  OAUTH_CODE_TTL_MS,
  createDpopSigner,
  decodeDpopProof,
  jwkThumbprint,
  signAccessToken,
  verifyDpopProof,
  type OAuthAccessClaims,
} from "./crypto.ts";
import { OAuthError } from "./errors.ts";
import { assertClientId, resolveCimdClient } from "./cimd.ts";
import { createKeyring, type Keyring } from "./keys.ts";
import type { TokenPairRows } from "./store.ts";
import { cryptoId, hashSecret, type AsStores } from "./stores.ts";
import type { ClientCacheRow, PendingAuthorizeRow } from "./tables.ts";

/** How long a consent screen has to answer. */
const CONSENT_TTL_MS = 10 * 60_000;

/** Issuer identity + canonical MCP resource URI for one AS instance. */
export interface AsIdentityOptions {
  /** Issuer origin, e.g. `https://api.example.com`. */
  readonly issuer: string;
  /** Canonical RFC 8707 resource URI clients must request, e.g. `https://mcp.example.com/mcp`. */
  readonly resource: string;
}

/** Stores backing the AS (see {@link createAsStores}). */
export type AsStoreBundle = AsStores;

/** Options for {@link createOauthAs}. */
export interface OauthAsOptions extends AsIdentityOptions {
  readonly stores: AsStoreBundle;
  readonly now?: () => number;
  /**
   * The auth secret that seals the signing keys, read on each use. Defaults to
   * `OKE_AUTH_SECRET`, then the development secret.
   */
  readonly secret?: () => string;
  /** Injectable CIMD document loader (tests). */
  readonly fetchDoc?: (url: string) => Promise<unknown>;
  /**
   * App consent screen path — authorize redirects unconsented users here
   * with `?consent=<id>` (the developer's own SPA renders the screen).
   */
  readonly consentPath?: string;
  /** Refresh-token TTL (default 14 days). */
  readonly refreshTtlMs?: number;
  /**
   * Resolve the signed-in gate.auth user id from an incoming browser
   * request (cookie/Bearer session) — used by `/oauth/authorize`.
   */
  readonly userFromRequest?: (request: Request) => Promise<string | undefined>;
}

/** A consent the user has given. */
export interface GrantedConsent {
  readonly clientId: string;
  readonly clientName: string | null;
  readonly scope: readonly string[];
  readonly resource: string;
  readonly grantedAt: number;
  readonly updatedAt: number;
}

/** Everything one request needs. */
interface Server {
  readonly options: OauthAsOptions;
  readonly now: () => number;
  readonly keyring: Keyring;
  readonly refreshTtlMs: number;
  readonly issuer: string;
  readonly clients: Map<string, ClientCacheRow>;
}

const AUTHORIZE_PATH = "/oauth/authorize";
const TOKEN_PATH = "/oauth/token";
const JWKS_PATH = "/oauth/jwks";
const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";
const PRM_METADATA_PATH = "/.well-known/oauth-protected-resource";
/** `oke_verifications.identifier` of a pending consent, followed by the user id. */
const CONSENT_IDENTIFIER = "oauth-consent:";

/**
 * Build the RFC 8414 authorization-server metadata document.
 *
 * @param issuer - Issuer origin
 * @param resource - Canonical resource URI advertised in `scopes` docs
 */
export function buildAuthorizationServerMetadata(issuer: string): Record<string, unknown> {
  const base = `${issuer.replace(/\/$/, "")}`;
  return {
    issuer: base,
    authorization_endpoint: `${base}${AUTHORIZE_PATH}`,
    token_endpoint: `${base}${TOKEN_PATH}`,
    jwks_uri: `${base}${JWKS_PATH}`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    dpop_signing_alg_values_supported: [DPOP_ALG],
    scopes_supported: ["openid", "profile", "email", "mcp:tools"],
  };
}

/**
 * Build the RFC 9728 protected-resource metadata document.
 *
 * @param resource - Canonical resource URI
 * @param issuer - AS issuer advertising authorization + token endpoints
 */
export function buildProtectedResourceMetadata(
  resource: string,
  issuer: string,
): Record<string, unknown> {
  const base = `${issuer.replace(/\/$/, "")}`;
  return {
    resource,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    resource_documentation: `${base}`,
  };
}

/**
 * RFC 6750 / RFC 9728 §5.1 challenge pointing unauthenticated MCP clients
 * at the protected-resource metadata.
 *
 * @param resource - Canonical resource URI
 * @param issuer - AS issuer
 */
export function wwwAuthenticateChallenge(resource: string, _issuer: string): string {
  const prm = `${new URL(resource).origin}${PRM_METADATA_PATH}`;
  return `Bearer resource_metadata="${prm}"`;
}

/**
 * Create the edge handler serving all AS endpoints.
 *
 * @param options - Identity, stores, clock, fetch injection
 */
export function createOauthAs(options: OauthAsOptions): {
  /** Plugin edge handler for the fixed AS paths. */
  edge(
    request: Request,
    info: { readonly method: string; readonly path: string },
  ): Promise<Response | undefined>;
  /** Display data for the app consent screen; only the user it was parked for. */
  describeConsent(pendingId: string, userId: string): Promise<ConsentDescription>;
  /** Grant consent + mint the authorization code (session user must match). */
  approveConsent(pendingId: string, userId: string): Promise<{ readonly redirectTo: string }>;
  /** Deny consent — redirects with `error=access_denied`. */
  denyConsent(pendingId: string, userId: string): Promise<{ readonly redirectTo: string }>;
  /** The user's consents for this resource. */
  listConsents(userId: string): Promise<readonly GrantedConsent[]>;
  /** Take a client's consent back and end its tokens. */
  revokeConsent(userId: string, clientId: string): Promise<void>;
  /** End every grant of the user, of every client. */
  revokeUser(userId: string): Promise<void>;
} {
  const now = options.now ?? (() => Date.now());
  const { grants, pending } = options.stores;
  const server: Server = {
    options,
    now,
    keyring: createKeyring({
      grants,
      issuer: options.issuer.replace(/\/$/, ""),
      secret:
        options.secret ?? (() => process.env["OKE_AUTH_SECRET"] ?? "oke-dev-auth-secret-change-me"),
      now,
    }),
    refreshTtlMs: options.refreshTtlMs ?? 14 * 24 * 60 * 60_000,
    issuer: options.issuer.replace(/\/$/, ""),
    clients: new Map(),
  };

  const findPending = async (pendingId: string, userId: string): Promise<PendingAuthorizeRow> => {
    const row = await pending.find(pendingId, now());
    if (!row || !row.identifier.startsWith(CONSENT_IDENTIFIER)) {
      throw new OAuthError("invalid_request", "unknown or expired consent request");
    }
    if (row.identifier !== `${CONSENT_IDENTIFIER}${userId}`) {
      throw new OAuthError("access_denied", "consent user mismatch");
    }
    return JSON.parse(row.value) as PendingAuthorizeRow;
  };
  /** Answer a pending consent: one caller does. */
  const takePending = async (pendingId: string, userId: string): Promise<PendingAuthorizeRow> => {
    const row = await findPending(pendingId, userId);
    if (!(await pending.consume(pendingId, now()))) {
      throw new OAuthError("invalid_request", "unknown or expired consent request");
    }
    return row;
  };

  return {
    async edge(request, info) {
      switch (info.path) {
        case AS_METADATA_PATH:
          if (info.method === "GET") {
            return Response.json(buildAuthorizationServerMetadata(options.issuer));
          }
          return undefined;
        case PRM_METADATA_PATH:
          if (info.method === "GET") {
            return Response.json(buildProtectedResourceMetadata(options.resource, options.issuer));
          }
          return undefined;
        case JWKS_PATH:
          if (info.method === "GET") {
            try {
              return Response.json(await server.keyring.jwks());
            } catch (err) {
              return jsonError(err);
            }
          }
          return undefined;
        case TOKEN_PATH:
          if (info.method === "POST") return handleToken(request, server);
          return undefined;
        case AUTHORIZE_PATH:
          if (info.method === "GET") return handleAuthorize(request, server).catch(jsonError);
          return undefined;
        default:
          return undefined;
      }
    },

    async describeConsent(pendingId, userId) {
      const row = await findPending(pendingId, userId);
      return {
        clientId: row.clientId,
        clientName: row.clientName,
        scope: [...row.scope],
        resource: row.resource,
      };
    },

    async approveConsent(pendingId, userId) {
      const row = await takePending(pendingId, userId);
      await grants.grantConsent({
        userId,
        clientId: row.clientId,
        clientName: row.clientName,
        resource: row.resource,
        scope: row.scope,
        now: now(),
      });
      const raw = await mintAuthorizationCode(options.stores, {
        userId,
        clientId: row.clientId,
        redirectUri: row.redirectUri,
        resource: row.resource,
        scope: row.scope,
        codeChallenge: row.codeChallenge,
        now: now(),
      });
      return {
        redirectTo: appendQuery(row.redirectUri, {
          code: raw,
          iss: server.issuer,
          ...(row.state !== undefined ? { state: row.state } : {}),
        }),
      };
    },

    async denyConsent(pendingId, userId) {
      const row = await takePending(pendingId, userId);
      return {
        redirectTo: appendQuery(row.redirectUri, {
          error: "access_denied",
          error_description: "resource owner denied the request",
          ...(row.state !== undefined ? { state: row.state } : {}),
        }),
      };
    },

    async listConsents(userId) {
      const rows = await grants.listConsents(userId, options.resource);
      return rows.map((row) => ({
        clientId: row.clientId,
        clientName: row.clientName,
        scope: [...row.scope],
        resource: row.resource,
        grantedAt: row.grantedAt,
        updatedAt: row.updatedAt,
      }));
    },

    async revokeConsent(userId, clientId) {
      await grants.revokeGrants({ userId, clientId, resource: options.resource }, now());
    },

    async revokeUser(userId) {
      await pending.invalidate(`${CONSENT_IDENTIFIER}${userId}`, now());
      await grants.revokeGrants({ userId }, now());
    },
  };
}

/** Consent-screen payload. */
export interface ConsentDescription {
  readonly clientId: string;
  readonly clientName: string | null;
  readonly scope: readonly string[];
  readonly resource: string;
}

/* ------------------------------------------------------------------ */
/* Authorize                                                           */
/* ------------------------------------------------------------------ */

async function handleAuthorize(request: Request, server: Server): Promise<Response> {
  const { options, now, issuer } = server;
  const url = new URL(request.url);
  const failRedirect = (redirectUri: string, code: string, description: string, state?: string) =>
    Response.redirect(
      appendQuery(redirectUri, {
        error: code,
        error_description: description,
        ...(state !== undefined ? { state } : {}),
      }),
      302,
    );

  const responseType = url.searchParams.get("response_type");
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const scopeRaw = url.searchParams.get("scope");
  const state = url.searchParams.get("state") ?? undefined;
  const resource = url.searchParams.get("resource");
  const challenge = url.searchParams.get("code_challenge");
  const challengeMethod = url.searchParams.get("code_challenge_method");

  if (clientId === null) return jsonError(new OAuthError("invalid_request", "missing client_id"));
  try {
    assertClientId(clientId, issuer);
  } catch (err) {
    return jsonError(err);
  }

  // The human signs in before anything is fetched: an anonymous request
  // cannot make this server call out.
  const userId = await resolveUserId(request, options);
  if (userId === undefined) {
    const next = encodeURIComponent(AUTHORIZE_PATH + url.search);
    return Response.redirect(`${issuer}/auth/sign-in?next=${next}`, 302);
  }

  let client: ClientCacheRow;
  try {
    client = await resolveCimdClient(server.clients, clientId, now(), options.fetchDoc);
  } catch (err) {
    return jsonError(err);
  }
  if (redirectUri === null || !client.metadata.redirect_uris.includes(redirectUri)) {
    return jsonError(new OAuthError("invalid_request", "redirect_uri not registered"));
  }

  if (responseType !== "code") {
    return failRedirect(
      redirectUri,
      "unsupported_response_type",
      "response_type must be code",
      state,
    );
  }
  if (challenge === null || challengeMethod !== "S256") {
    return failRedirect(redirectUri, "invalid_request", "PKCE S256 is required", state);
  }
  // RFC 8707 MUST — every authorization request carries resource, matching
  // the canonical URI exactly (no prefix games).
  if (resource !== options.resource) {
    return failRedirect(
      redirectUri,
      "invalid_target",
      `resource must be ${options.resource}`,
      state,
    );
  }

  const requestedScopes = scopeRaw !== null ? scopeRaw.split(" ").filter(Boolean) : [];

  const { grants, pending } = options.stores;
  const existing = await grants.findConsent(userId, clientId, options.resource);
  const covered =
    existing !== undefined &&
    existing.revokedAt === null &&
    requestedScopes.every((s) => existing.scope.includes(s));

  if (!covered) {
    // Hand the decision to the app's own consent screen: park the fully
    // validated context server-side; the screen only ever sees a pending id.
    const pendingId = cryptoId();
    const parked: PendingAuthorizeRow = {
      userId,
      clientId,
      clientName: client.metadata.client_name ?? null,
      redirectUri,
      resource: options.resource,
      scope: requestedScopes,
      codeChallenge: challenge,
      ...(state !== undefined ? { state } : {}),
    };
    const t = now();
    await pending.add({
      id: pendingId,
      identifier: `${CONSENT_IDENTIFIER}${userId}`,
      value: JSON.stringify(parked),
      expiresAt: t + CONSENT_TTL_MS,
      createdAt: t,
      consumedAt: null,
      attempts: 0,
    });
    const target = options.consentPath ?? "/oauth/consent";
    return Response.redirect(
      appendQuery(target.startsWith("/") ? `${issuer}${target}` : target, { consent: pendingId }),
      302,
    );
  }

  const code = await mintAuthorizationCode(options.stores, {
    userId,
    clientId,
    redirectUri,
    resource: options.resource,
    scope: requestedScopes.length > 0 ? requestedScopes : existing.scope,
    codeChallenge: challenge,
    now: now(),
  });
  return Response.redirect(
    appendQuery(redirectUri, {
      code,
      iss: issuer,
      ...(state !== undefined ? { state } : {}),
    }),
    302,
  );
}

/* ------------------------------------------------------------------ */
/* Token                                                               */
/* ------------------------------------------------------------------ */

type FormParams = URLSearchParams;

async function handleToken(request: Request, server: Server): Promise<Response> {
  let form: FormParams;
  try {
    const raw = await request.text();
    form = new URLSearchParams(raw);
  } catch {
    return jsonError(new OAuthError("invalid_request", "form-encoded body required"));
  }
  const grantType = form.get("grant_type");
  try {
    if (grantType === "authorization_code") {
      return jsonOk(await tokenByCode(request, form, server));
    }
    if (grantType === "refresh_token") {
      return jsonOk(await tokenByRefresh(request, form, server));
    }
    throw new OAuthError("unsupported_grant_type", "only authorization_code and refresh_token");
  } catch (err) {
    return jsonError(err);
  }
}

/** The thumbprint of the key the request's DPoP proof shows. */
async function proofKey(request: Request, server: Server, now: number): Promise<string> {
  // DPoP is mandatory (locked decision 2) — the proof binds the token to this
  // client's key via cnf.jkt. Its URL is the issuer's, not the one a proxy sends.
  const proof = request.headers.get("dpop");
  if (!proof) throw new OAuthError("invalid_request", "DPoP proof required");
  const htu = `${server.issuer}${TOKEN_PATH}`;
  return jwkThumbprint(await verifyDpopProof(proof, { htm: "POST", htu, now }));
}

async function tokenByCode(
  request: Request,
  form: FormParams,
  server: Server,
): Promise<TokenResponse> {
  const { options, refreshTtlMs } = server;
  const { grants } = options.stores;
  const t = server.now();
  const code = form.get("code");
  const clientId = form.get("client_id");
  const redirectUri = form.get("redirect_uri");
  const verifier = form.get("code_verifier");
  const resource = form.get("resource");
  if (!code || !clientId || !redirectUri || !verifier || !resource) {
    throw new OAuthError(
      "invalid_request",
      "code, client_id, redirect_uri, code_verifier, resource are required",
    );
  }
  if (resource !== options.resource) {
    throw new OAuthError("invalid_target", `resource must be ${options.resource}`);
  }

  const row = await grants.findCode(await hashSecret(code));
  if (!row) throw new OAuthError("invalid_grant", "unknown authorization code");
  if (row.clientId !== clientId) throw new OAuthError("invalid_grant", "client mismatch");
  if (row.redirectUri !== redirectUri)
    throw new OAuthError("invalid_grant", "redirect_uri mismatch");
  if (row.resource !== resource) throw new OAuthError("invalid_target", "resource mismatch");
  if ((await pkceS256(verifier)) !== row.codeChallenge) {
    throw new OAuthError("invalid_grant", "PKCE verification failed");
  }
  const jkt = await proofKey(request, server, t);
  // Used twice: whoever used it first may not be who asked for it.
  const replayed = async (): Promise<never> => {
    await grants.revokeFamily(row.familyId, t);
    throw new OAuthError("invalid_grant", "authorization code replayed");
  };
  if (row.consumedAt !== null) return replayed();
  if (row.expiresAt <= t) throw new OAuthError("invalid_grant", "authorization code expired");

  const { pair, response } = await buildTokenPair(server, { ...row, jkt, now: t });
  if (!(await grants.redeemCode(row.id, pair, t, t + refreshTtlMs))) return replayed();
  return response;
}

async function tokenByRefresh(
  request: Request,
  form: FormParams,
  server: Server,
): Promise<TokenResponse> {
  const { options } = server;
  const { grants } = options.stores;
  const t = server.now();
  const raw = form.get("refresh_token");
  const clientId = form.get("client_id");
  const resource = form.get("resource");
  if (!raw || !clientId || !resource) {
    throw new OAuthError("invalid_request", "refresh_token, client_id, resource are required");
  }
  if (resource !== options.resource) {
    throw new OAuthError("invalid_target", `resource must be ${options.resource}`);
  }
  const row = await grants.findRefresh(await hashSecret(raw));
  if (!row) throw new OAuthError("invalid_grant", "unknown refresh token");

  // Rotation with family reuse detection (same model as oke_refresh_tokens).
  const reused = async (): Promise<never> => {
    await grants.revokeFamily(row.familyId, t);
    throw new OAuthError("invalid_grant", "refresh token reuse detected; family revoked");
  };
  if (row.usedAt !== null || row.revokedAt !== null) return reused();
  if (row.expiresAt <= t) throw new OAuthError("invalid_grant", "refresh token expired");
  if (row.clientId !== clientId) throw new OAuthError("invalid_grant", "client mismatch");
  if (row.resource !== resource) throw new OAuthError("invalid_target", "resource mismatch");
  const jkt = await proofKey(request, server, t);
  if (row.jkt !== jkt) {
    throw new OAuthError("invalid_grant", "DPoP key mismatch for this grant");
  }

  // The next pair keeps the key and the family, so reuse ends all of it.
  const { pair, response } = await buildTokenPair(server, { ...row, jkt, now: t });
  if (!(await grants.rotateRefresh(row.id, pair, t))) return reused();
  return response;
}

/* ------------------------------------------------------------------ */
/* Shared issuance                                                     */
/* ------------------------------------------------------------------ */

/** Token endpoint success payload (RFC 6749 §5.1 + DPoP fields). */
export interface TokenResponse {
  readonly access_token: string;
  readonly token_type: "DPoP";
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly scope: string;
}

/** Sign an access token and make the rows of it and its refresh token. */
async function buildTokenPair(
  server: Server,
  input: {
    userId: string;
    clientId: string;
    resource: string;
    scope: readonly string[];
    familyId: string;
    jkt: string;
    now: number;
  },
): Promise<{ readonly pair: TokenPairRows; readonly response: TokenResponse }> {
  const { userId, clientId, resource, scope, familyId, jkt, now } = input;
  const jti = cryptoId();
  const expiresInSec = Math.floor(OAUTH_ACCESS_TTL_MS / 1000);
  const claims: OAuthAccessClaims = {
    iss: server.issuer,
    sub: userId,
    client_id: clientId,
    aud: resource,
    scope: scope.join(" "),
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + expiresInSec,
    jti,
    cnf: { jkt },
  };
  const accessToken = await signAccessToken(await server.keyring.signing(), claims);
  const refreshRaw = `ort_${cryptoId()}`;
  const grant = { familyId, userId, clientId, resource, scope, jkt, revokedAt: null };
  return {
    pair: {
      access: { id: jti, ...grant, expiresAt: now + OAUTH_ACCESS_TTL_MS, createdAt: now },
      // A family keeps its generations side by side, so reuse finds them all.
      refresh: {
        id: cryptoId(),
        ...grant,
        hash: await hashSecret(refreshRaw),
        expiresAt: now + server.refreshTtlMs,
        usedAt: null,
      },
    },
    response: {
      access_token: accessToken,
      token_type: "DPoP",
      expires_in: expiresInSec,
      refresh_token: refreshRaw,
      scope: scope.join(" "),
    },
  };
}

/**
 * Mint a single-use authorization code (authorize redirect path and the
 * consent-approve Flow both land here).
 *
 * @param stores - Store bundle
 * @param input - Grant context captured at authorize time
 */
export async function mintAuthorizationCode(
  stores: AsStoreBundle,
  input: {
    userId: string;
    clientId: string;
    redirectUri: string;
    resource: string;
    scope: readonly string[];
    codeChallenge: string;
    now: number;
  },
): Promise<string> {
  const raw = `oac_${cryptoId()}`;
  const { now, ...grant } = input;
  await stores.grants.addCode({
    id: cryptoId(),
    codeHash: await hashSecret(raw),
    familyId: cryptoId(),
    ...grant,
    expiresAt: now + OAUTH_CODE_TTL_MS,
    consumedAt: null,
    createdAt: now,
  });
  return raw;
}

async function resolveUserId(
  request: Request,
  options: OauthAsOptions,
): Promise<string | undefined> {
  const resolver = options.userFromRequest;
  if (!resolver) return undefined;
  try {
    return await resolver(request);
  } catch (err) {
    // A database that cannot say who this is has not said "nobody".
    if (err instanceof AuthStoreUnavailableError) throw err;
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Rendering helpers                                                   */
/* ------------------------------------------------------------------ */

function oauthErrorBody(err: unknown): { error: string; error_description?: string } {
  if (isOutage(err)) return { error: "temporarily_unavailable" };
  if (err instanceof OAuthError) {
    return {
      error: err.code,
      ...(err.description ? { error_description: err.description } : {}),
    };
  }
  return { error: "server_error" };
}

function isOutage(err: unknown): boolean {
  return err instanceof Error && err.name === "AuthStoreUnavailableError";
}

function statusOf(err: unknown): number {
  if (isOutage(err)) return 503;
  if (err instanceof OAuthError) return err.status;
  return 500;
}

function jsonOk(body: TokenResponse): Response {
  return Response.json(body, {
    headers: { "cache-control": "no-store", pragma: "no-cache" },
  });
}

function jsonError(err: unknown): Response {
  return Response.json(oauthErrorBody(err), {
    status: statusOf(err),
    headers: { "cache-control": "no-store", pragma: "no-cache" },
  });
}

function appendQuery(uri: string, params: Record<string, string>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Re-exported for tests / consent flows.
export { createDpopSigner, decodeDpopProof, OAuthError };
export { bindAsStoresSql, createAsStores, cryptoId, hashSecret } from "./stores.ts";
