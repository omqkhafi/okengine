/**
 * Authorization Server table names and row shapes — `oke_oauth_` prefix, kept
 * off `AUTH_TABLES` so Store-only / non-MCP graphs never pin the AS schema.
 * The tables themselves are `okeOauthTables` (`okengine/tables`).
 */

/** Opt-in via the `mcpOauth` plugin. */
export const OAUTH_AS_TABLES = {
  /** ES256 signing keys — public JWK inline, private material sealed. */
  signingKeys: "oke_oauth_signing_keys",
  /** Single-use authorization codes (SHA-256 hashed at rest). */
  authCodes: "oke_oauth_auth_codes",
  /** Issued access tokens — `resource` (RFC 8707) + `cnf.jkt` (RFC 9449). */
  accessTokens: "oke_oauth_access_tokens",
  /** Rotating refresh tokens — same binding fields as access tokens. */
  refreshTokens: "oke_oauth_refresh_tokens",
  /** Per-(user, client, resource) consent grants. */
  consents: "oke_oauth_consents",
} as const;

/** Metadata document fetched from a CIMD `client_id` URL (draft-ietf-oauth-client-id-metadata-document). */
export interface CimdClientMetadata {
  /** Must equal the CIMD URL exactly. */
  readonly client_id: string;
  readonly client_name?: string;
  /** Exact registered redirect URIs — never derived from a request. */
  readonly redirect_uris: readonly string[];
  readonly grant_types?: readonly string[];
  readonly response_types?: readonly string[];
  readonly token_endpoint_auth_method?: string;
  /** Space-separated scope vocabulary the client may request. */
  readonly scope?: string;
  readonly jwks_uri?: string;
  readonly jwks?: unknown;
}

/** Cached CIMD snapshot. */
export interface ClientCacheRow {
  readonly clientId: string;
  readonly metadata: CimdClientMetadata;
  readonly fetchedAt: number;
}

/** One ES256 signing key of an issuer. */
export interface SigningKeyRow {
  readonly kid: string;
  readonly issuer: string;
  readonly publicJwk: Readonly<Record<string, string>>;
  /** The private JWK, sealed with a key derived from the auth secret. */
  readonly privateKey: string;
  readonly createdAt: number;
  /** `null` while it signs; once replaced, when its public key stops being published. */
  readonly expiresAt: number | null;
}

/** One authorization code row — the code itself is never stored. */
export interface AuthCodeRow {
  readonly id: string;
  /** SHA-256 hex of the raw code. */
  readonly codeHash: string;
  /** Family of the tokens this code is exchanged for. */
  readonly familyId: string;
  readonly userId: string;
  readonly clientId: string;
  /** Exact redirect URI captured at authorize time. */
  readonly redirectUri: string;
  /** Canonical RFC 8707 resource URI. */
  readonly resource: string;
  readonly scope: readonly string[];
  readonly codeChallenge: string;
  /** A used code is kept until then, so a replay is still seen. */
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly createdAt: number;
}

/** One issued access token row, keyed by `jti`. */
export interface AccessTokenRow {
  readonly id: string;
  readonly familyId: string;
  readonly userId: string;
  readonly clientId: string;
  readonly resource: string;
  readonly scope: readonly string[];
  readonly jkt: string | null;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
  readonly createdAt: number;
}

/** One rotating refresh-token row (family model mirrors `oke_refresh_tokens`). */
export interface AsRefreshTokenRow {
  readonly id: string;
  readonly familyId: string;
  readonly userId: string;
  readonly clientId: string;
  readonly resource: string;
  readonly scope: readonly string[];
  readonly jkt: string | null;
  /** SHA-256 hex of the raw token. */
  readonly hash: string;
  readonly expiresAt: number;
  readonly usedAt: number | null;
  readonly revokedAt: number | null;
}

/**
 * Per-(user, client, resource) consent — who consented to what, when.
 * Scope merges on re-approval; revocation is in place.
 */
export interface ConsentRow {
  readonly userId: string;
  readonly clientId: string;
  readonly clientName: string | null;
  readonly resource: string;
  /** Cumulative granted scopes across approvals until revoked. */
  readonly scope: readonly string[];
  readonly grantedAt: number;
  readonly updatedAt: number;
  readonly revokedAt: number | null;
}

/**
 * A validated authorize request parked for the app consent screen.
 * Created only after full validation; consumed once by approve/deny.
 */
export interface PendingAuthorizeRow {
  readonly userId: string;
  readonly clientId: string;
  readonly clientName: string | null;
  readonly redirectUri: string;
  readonly resource: string;
  readonly scope: readonly string[];
  readonly codeChallenge: string;
  readonly state?: string;
}
