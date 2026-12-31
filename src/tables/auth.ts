/**
 * Auth tables the host schema owns: API keys, identities, credentials, sessions, refresh
 * tokens, verification challenges, second factors and passkeys.
 * Spread `okeAuthTables` when the app enables the auth element's SQL stores.
 */
import { index, sql, table, t } from "okmodel/pg";

import { engineTable, ms } from "./engine.ts";

/** API keys, hashed at rest. */
// app grant: keys are upserted (create, revoke, last use); never deleted.
const apiKeys = table(
  "oke_api_keys",
  {
    id: t.text().primaryKey(),
    plane: t.text(),
    hash: t.text().hidden(),
    name: t.text(),
    scopes: t.text().default("[]"),
    expiresAt: ms().nullable().sqlName("expires_at"),
    rateLimit: t.text().nullable().sqlName("rate_limit"),
    ipAllowlist: t.text().default("[]").sqlName("ip_allowlist"),
    creatorId: t.text().sqlName("creator_id"),
    creatorScopes: t.text().default("[]").sqlName("creator_scopes"),
    createdAt: ms().sqlName("created_at"),
    lastUsedAt: ms().nullable().sqlName("last_used_at"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
    tenantId: t.text().nullable().sqlName("tenant_id"),
  },
  engineTable(["select", "insert", "update"], {
    select: [
      "id",
      "plane",
      "name",
      "scopes",
      "expires_at",
      "rate_limit",
      "ip_allowlist",
      "creator_id",
      "creator_scopes",
      "created_at",
      "last_used_at",
      "revoked_at",
      "tenant_id",
    ],
  }),
);

/** User-plane identities. */
// app grant: identities are upserted; never deleted.
const identities = table(
  "oke_identities",
  {
    id: t.text().primaryKey(),
    email: t.text().sensitive(),
    name: t.text().sensitive(),
    emailVerified: t.integer().default(0).sqlName("email_verified"),
    status: t.text().default("active"),
    createdAt: ms().sqlName("created_at"),
    updatedAt: ms().sqlName("updated_at"),
    extraJson: t.text().default("{}").sensitive().sqlName("extra_json"),
  },
  {
    ...engineTable(["select", "insert", "update"], {
      select: ["id", "email_verified", "status", "created_at", "updated_at"],
    }),
    // One user per email, on every instance. A sign-in without an email has `''`.
    indexes: (c) => [
      index(c.email)
        .unique()
        .name("oke_identities_email_idx")
        .where(sql`${c.email} <> ''`),
    ],
  },
);

/** Sign-in methods linked to an identity. */
// app grant: credentials are upserted; deleted only when a proven email reclaims an
// unverified account, which drops every other sign-in method.
const credentials = table(
  "oke_credentials",
  {
    id: t.text().primaryKey(),
    userId: t.text().sqlName("user_id"),
    provider: t.text(),
    providerAccountId: t.text().sensitive().sqlName("provider_account_id"),
    passwordHash: t.text().nullable().hidden().sqlName("password_hash"),
    createdAt: ms().sqlName("created_at"),
    updatedAt: ms().sqlName("updated_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: ["id", "user_id", "provider", "created_at", "updated_at"],
    }),
    indexes: (c) => [
      // One account per provider id, on every instance.
      index(c.provider, c.providerAccountId).unique().name("oke_credentials_provider_idx"),
      index(c.userId).name("oke_credentials_user_idx"),
    ],
  },
);

/** User-plane sessions. */
// app grant: inserted at sign-in, updated on revoke and activity, deleted once expired.
const sessions = table(
  "oke_sessions",
  {
    id: t.text().primaryKey(),
    plane: t.text(),
    principalId: t.text().sqlName("principal_id"),
    familyId: t.text().sqlName("family_id"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
    createdAt: ms().sqlName("created_at"),
    expiresAt: ms().sqlName("expires_at"),
    lastActiveAt: ms().sqlName("last_active_at"),
    scopes: t.text().default("[]"),
    audience: t.text().nullable(),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"]),
    indexes: (c) => [
      index(c.plane, c.principalId).name("oke_sessions_principal_idx"),
      index(c.familyId).name("oke_sessions_family_idx"),
      index(c.expiresAt).name("oke_sessions_expires_idx"),
    ],
  },
);

/** Refresh tokens, hashed at rest. */
// app grant: inserted at issue, marked used or revoked by rotation, deleted with their
// expired session.
const refreshTokens = table(
  "oke_refresh_tokens",
  {
    id: t.text().primaryKey(),
    sessionId: t.text().sqlName("session_id"),
    familyId: t.text().sqlName("family_id"),
    hash: t.text().hidden(),
    expiresAt: ms().sqlName("expires_at"),
    usedAt: ms().nullable().sqlName("used_at"),
    revokedAt: ms().nullable().sqlName("revoked_at"),
    tid: t.text().nullable(),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: ["id", "session_id", "family_id", "expires_at", "used_at", "revoked_at", "tid"],
    }),
    indexes: (c) => [
      index(c.hash).unique().name("oke_refresh_tokens_hash_idx"),
      index(c.familyId).name("oke_refresh_tokens_family_idx"),
      index(c.sessionId).name("oke_refresh_tokens_session_idx"),
    ],
  },
);

/** Challenges of the sign-in plugins: codes, magic links, OAuth state. */
// app grant: inserted per challenge, updated when used or guessed at, deleted once expired.
const verifications = table(
  "oke_verifications",
  {
    id: t.text().primaryKey(),
    identifier: t.text().sensitive(),
    value: t.text().hidden(),
    expiresAt: ms().sqlName("expires_at"),
    createdAt: ms().sqlName("created_at"),
    consumedAt: ms().nullable().sqlName("consumed_at"),
    attempts: t.integer().default(0),
    sealedOtp: t.text().nullable().hidden().sqlName("sealed_otp"),
    lastDeliveredAt: ms().nullable().sqlName("last_delivered_at"),
    lastChannel: t.text().nullable().sqlName("last_channel"),
    email: t.text().nullable().sensitive(),
    phone: t.text().nullable().sensitive(),
    sessionId: t.text().nullable().sqlName("session_id"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: [
        "id",
        "expires_at",
        "created_at",
        "consumed_at",
        "attempts",
        "last_delivered_at",
        "last_channel",
        "session_id",
      ],
    }),
    indexes: (c) => [
      index(c.identifier).name("oke_verifications_identifier_idx"),
      index(c.value).name("oke_verifications_value_idx"),
      index(c.expiresAt).name("oke_verifications_expires_idx"),
    ],
  },
);

/** Second factors: one per user who offered or confirmed one. */
// app grant: inserted at enrolment, updated on confirm and each use, deleted on disable.
const twoFactor = table(
  "oke_two_factor",
  {
    userId: t.text().primaryKey().sqlName("user_id"),
    method: t.text(),
    secret: t.text().hidden(),
    enabled: t.integer().default(0),
    recoveryHashes: t.text().default("[]").hidden().sqlName("recovery_hashes"),
    email: t.text().nullable().sensitive(),
    lastStep: ms().nullable().sqlName("last_step"),
    pendingMethod: t.text().nullable().sqlName("pending_method"),
    pendingSecret: t.text().nullable().hidden().sqlName("pending_secret"),
    pendingRecoveryHashes: t.text().nullable().hidden().sqlName("pending_recovery_hashes"),
    pendingEmail: t.text().nullable().sensitive().sqlName("pending_email"),
    createdAt: ms().sqlName("created_at"),
    updatedAt: ms().sqlName("updated_at"),
  },
  engineTable(["select", "insert", "update", "delete"], {
    select: [
      "user_id",
      "method",
      "enabled",
      "last_step",
      "pending_method",
      "created_at",
      "updated_at",
    ],
  }),
);

/** Passkeys, one per registered credential. */
// app grant: inserted at registration, counter updated at sign-in, deleted on a clone.
const passkeys = table(
  "oke_passkeys",
  {
    credentialId: t.text().primaryKey().sensitive().sqlName("credential_id"),
    userId: t.text().sqlName("user_id"),
    publicKey: t.text().hidden().sqlName("public_key"),
    counter: ms().default(0),
    createdAt: ms().sqlName("created_at"),
  },
  {
    ...engineTable(["select", "insert", "update", "delete"], {
      select: ["user_id", "counter", "created_at"],
    }),
    indexes: (c) => [index(c.userId).name("oke_passkeys_user_idx")],
  },
);

/** Host auth tables. */
export const okeAuthTables = [
  apiKeys,
  identities,
  credentials,
  sessions,
  refreshTokens,
  verifications,
  twoFactor,
  passkeys,
] as const;
