/**
 * Auth tables the host schema owns: API keys, identities, and credentials.
 * Spread `okeAuthTables` when the app enables the auth element's SQL stores.
 */
import { index, table, t } from "okmodel/pg";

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
  engineTable(["select", "insert", "update"], {
    select: ["id", "email_verified", "status", "created_at", "updated_at"],
  }),
);

/** Sign-in methods linked to an identity. */
// app grant: credentials are upserted; never deleted.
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
    ...engineTable(["select", "insert", "update"], {
      select: ["id", "user_id", "provider", "created_at", "updated_at"],
    }),
    indexes: (c) => [
      index(c.provider, c.providerAccountId).name("oke_credentials_provider_idx"),
      index(c.userId).name("oke_credentials_user_idx"),
    ],
  },
);

/** Host auth tables. */
export const okeAuthTables = [apiKeys, identities, credentials] as const;
