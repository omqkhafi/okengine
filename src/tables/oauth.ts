/**
 * Tables of the MCP OAuth server (`mcpOauth()`): signing keys, codes, tokens
 * and consents. Opt-in next to `okeAuthTables`, since most apps have no OAuth
 * server; spread `okeOauthTables` with it.
 */
import { index, sql, table, t } from "okmodel/pg";

import { engineTable, ms } from "./engine.ts";

/** ES256 signing keys. */
// app grant: inserted when an issuer has none, updated when retired, deleted once no token
// it signed can still be alive.
const signingKeys = table(
  "oke_oauth_signing_keys",
  {
    kid: t.text().primaryKey(),
    issuer: t.text(),
    publicJwk: t.text().sqlName("public_jwk"),
    privateKey: t.text().hidden().sqlName("private_key"),
    createdAt: ms().sqlName("created_at"),
    expiresAt: ms().nullable().sqlName("expires_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: ["kid", "issuer", "public_jwk", "created_at", "expires_at"],
    }),
    indexes: (c) => [
      // One active key per issuer: two instances that start together get the same one.
      index(c.issuer)
        .unique()
        .name("oke_oauth_signing_keys_active_idx")
        .where(sql`${c.expiresAt} IS NULL`),
      index(c.expiresAt).name("oke_oauth_signing_keys_expires_idx"),
    ],
  },
);

/** Authorization codes, hashed at rest. */
// app grant: inserted at authorize, updated when used, deleted by a revocation and once
// expired.
const authCodes = table(
  "oke_oauth_auth_codes",
  {
    id: t.text().primaryKey(),
    codeHash: t.text().hidden().sqlName("code_hash"),
    familyId: t.text().sqlName("family_id"),
    userId: t.text().sqlName("user_id"),
    clientId: t.text().sqlName("client_id"),
    redirectUri: t.text().sqlName("redirect_uri"),
    resource: t.text(),
    scope: t.text(),
    codeChallenge: t.text().hidden().sqlName("code_challenge"),
    expiresAt: ms().sqlName("expires_at"),
    consumedAt: ms().nullable().sqlName("consumed_at"),
    createdAt: ms().sqlName("created_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: [
        "id",
        "family_id",
        "user_id",
        "client_id",
        "resource",
        "scope",
        "expires_at",
        "consumed_at",
        "created_at",
      ],
    }),
    indexes: (c) => [
      index(c.codeHash).unique().name("oke_oauth_auth_codes_hash_idx"),
      index(c.userId).name("oke_oauth_auth_codes_user_idx"),
      index(c.expiresAt).name("oke_oauth_auth_codes_expires_idx"),
    ],
  },
);

/** Issued access tokens, by `jti`. */
// app grant: inserted at issue, updated when revoked, deleted once expired.
const accessTokens = table(
  "oke_oauth_access_tokens",
  {
    id: t.text().primaryKey(),
    familyId: t.text().sqlName("family_id"),
    userId: t.text().sqlName("user_id"),
    clientId: t.text().sqlName("client_id"),
    resource: t.text(),
    scope: t.text(),
    jkt: t.text().nullable().hidden(),
    expiresAt: ms().sqlName("expires_at"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
    createdAt: ms().sqlName("created_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: [
        "id",
        "family_id",
        "user_id",
        "client_id",
        "resource",
        "scope",
        "expires_at",
        "revoked_at",
        "created_at",
      ],
    }),
    indexes: (c) => [
      index(c.familyId).name("oke_oauth_access_tokens_family_idx"),
      index(c.userId).name("oke_oauth_access_tokens_user_idx"),
      index(c.expiresAt).name("oke_oauth_access_tokens_expires_idx"),
    ],
  },
);

/** Rotating refresh tokens, hashed at rest. */
// app grant: inserted at issue, marked used or revoked, deleted once expired.
const refreshTokens = table(
  "oke_oauth_refresh_tokens",
  {
    id: t.text().primaryKey(),
    familyId: t.text().sqlName("family_id"),
    userId: t.text().sqlName("user_id"),
    clientId: t.text().sqlName("client_id"),
    resource: t.text(),
    scope: t.text(),
    jkt: t.text().nullable().hidden(),
    hash: t.text().hidden(),
    expiresAt: ms().sqlName("expires_at"),
    usedAt: ms().nullable().sqlName("used_at"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: [
        "id",
        "family_id",
        "user_id",
        "client_id",
        "resource",
        "scope",
        "expires_at",
        "used_at",
        "revoked_at",
      ],
    }),
    indexes: (c) => [
      index(c.hash).unique().name("oke_oauth_refresh_tokens_hash_idx"),
      index(c.familyId).name("oke_oauth_refresh_tokens_family_idx"),
      index(c.userId).name("oke_oauth_refresh_tokens_user_idx"),
      index(c.expiresAt).name("oke_oauth_refresh_tokens_expires_idx"),
    ],
  },
);

/** What each user allowed each client on each resource. */
// app grant: inserted at first approval, updated on the next one and on revoke; never
// deleted.
const consents = table(
  "oke_oauth_consents",
  {
    id: t.text().primaryKey(),
    userId: t.text().sqlName("user_id"),
    clientId: t.text().sqlName("client_id"),
    clientName: t.text().nullable().sqlName("client_name"),
    resource: t.text(),
    scope: t.text(),
    grantedAt: ms().sqlName("granted_at"),
    updatedAt: ms().sqlName("updated_at"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
  },
  {
    ...engineTable(["select", "insert", "update"]),
    indexes: (c) => [
      index(c.userId, c.clientId, c.resource).unique().name("oke_oauth_consents_grant_idx"),
    ],
  },
);

/** Tables of the MCP OAuth server. */
export const okeOauthTables = [
  signingKeys,
  authCodes,
  accessTokens,
  refreshTokens,
  consents,
] as const;
