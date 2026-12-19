/**
 * Console operator-plane tables. In 0.24.1 they live in the `oke_console`
 * Postgres schema. OKModel sets a schema per catalog, not per table, so these
 * go in their own `schema()` with `namespace: "oke_console"` in the `okm`
 * config. Spreading them into the app schema would create them in `public`.
 *
 * Only the Console touches them, as `oke_console` (`CONSOLE_DATABASE_URL`): `oke_app` is granted
 * nothing here, and `oke_console` the privileges listed per table.
 */
import { table, t } from "okmodel/pg";

import { consoleOnlyTable, ms } from "./engine.ts";

/** Operators. */
// console grant: operators are upserted; never deleted.
const operators = table(
  "oke_operators",
  {
    id: t.text().primaryKey(),
    email: t.text().unique().sensitive(),
    name: t.text().sensitive(),
    status: t.text(),
    mfaEnabled: t.boolean().default(false).sqlName("mfa_enabled"),
    invitedBy: t.text().nullable().sqlName("invited_by"),
    lastSeenAt: ms().nullable().sqlName("last_seen_at"),
  },
  consoleOnlyTable(["select", "insert", "update"]),
);

/** Operator password credentials. */
// console grant: credentials are upserted; never deleted.
const operatorCredentials = table(
  "oke_operator_credentials",
  {
    operatorId: t.text().primaryKey().references("oke_operators").sqlName("operator_id"),
    passwordHash: t.text().hidden().sqlName("password_hash"),
    loginEnabled: t.boolean().default(true).sqlName("login_enabled"),
  },
  consoleOnlyTable(["select", "insert", "update"]),
);

/** Operator SSO links. */
// console grant: links are replaced per operator (delete, then insert).
const operatorSsoLinks = table(
  "oke_operator_sso_links",
  {
    operatorId: t.text().references("oke_operators").sqlName("operator_id"),
    provider: t.text(),
    subject: t.text().sensitive(),
  },
  {
    ...consoleOnlyTable(["select", "insert", "delete"]),
    primaryKey: ["operatorId", "provider", "subject"],
  },
);

/** Operator roles. */
// console grant: roles are replaced per operator (delete, then insert).
const operatorRoles = table(
  "oke_operator_roles",
  { operatorId: t.text().references("oke_operators").sqlName("operator_id"), role: t.text() },
  {
    ...consoleOnlyTable(["select", "insert", "delete"]),
    primaryKey: ["operatorId", "role"],
  },
);

/** Hybrid sessions. */
// console grant: the store is rewritten whole (delete, then insert).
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
    lastActiveAt: ms().nullable().sqlName("last_active_at"),
    scopes: t.text().default("[]"),
    audience: t.text().nullable(),
  },
  consoleOnlyTable(["select", "insert", "delete"]),
);

/** Refresh tokens, hashed at rest. */
// console grant: the store is rewritten whole (delete, then insert).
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
  },
  consoleOnlyTable(["select", "insert", "delete"]),
);

/** Console operator-plane tables. */
export const okeConsoleTables = [
  operators,
  operatorCredentials,
  operatorSsoLinks,
  operatorRoles,
  sessions,
  refreshTokens,
] as const;
