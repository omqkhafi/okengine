/**
 * {@link IdentityStore} on `oke.oke_identities` / `oke.oke_credentials`, on the
 * app's `store.sql()` connection. Rows are read by key; the unique indexes on
 * the email and on the provider id hold across instances.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import {
  IdentityError,
  type IdentityStore,
  type UserAccountRow,
  type UserIdentityRow,
} from "./identity.ts";
import { pageOf } from "./page.ts";
import { AuthStoreUnavailableError } from "./sessions.ts";
import { ask, numberOrNull } from "./sql-rows.ts";
import { AUTH_TABLES } from "./tables.ts";

const USER_COLUMNS = "id, email, name, email_verified, status, created_at, updated_at, extra_json";
const ACCOUNT_COLUMNS =
  "id, user_id, provider, provider_account_id, password_hash, created_at, updated_at";

/**
 * Users and accounts on a SQL connection. The tables are made by the migration role.
 *
 * @param sql - Connection
 * @param userTable - Physical `oke_identities`
 * @param accountTable - Physical `oke_credentials`
 */
export function createSqlIdentityStore(
  sql: SqlConnection,
  userTable: string = engineRef(AUTH_TABLES.identities),
  accountTable: string = engineRef(AUTH_TABLES.credentials),
): IdentityStore {
  const userValues = (user: UserIdentityRow): unknown[] => [
    user.id,
    user.email,
    user.name,
    user.emailVerified ? 1 : 0,
    user.status,
    user.createdAt,
    user.updatedAt,
    JSON.stringify(user.extra),
  ];
  const accountValues = (account: UserAccountRow): unknown[] => [
    account.id,
    account.userId,
    account.provider,
    account.providerAccountId,
    account.passwordHash,
    account.createdAt,
    account.updatedAt,
  ];

  /** An insert, with a unique violation told as the identity error it is. */
  async function add(statement: string, params: readonly unknown[]): Promise<void> {
    try {
      await ask(sql, statement, params);
    } catch (error) {
      const said = uniqueViolation(error);
      if (said === undefined) throw error;
      if (said.includes("oke_identities_email")) {
        throw new IdentityError("email_taken", "email already registered");
      }
      throw new IdentityError("account_taken", "sign-in method already registered");
    }
  }

  return {
    async findUser(id) {
      const [raw] = await ask(sql, `SELECT ${USER_COLUMNS} FROM ${userTable} WHERE id = ?`, [id]);
      return raw === undefined ? undefined : userFromSql(raw);
    },

    async findUserByEmail(email) {
      if (email === "") return undefined;
      const [raw] = await ask(
        sql,
        // `email <> ''` lets the partial unique index answer.
        `SELECT ${USER_COLUMNS} FROM ${userTable} WHERE email = ? AND email <> ''`,
        [email],
      );
      return raw === undefined ? undefined : userFromSql(raw);
    },

    async findAccount(provider, providerAccountId) {
      const [raw] = await ask(
        sql,
        `SELECT ${ACCOUNT_COLUMNS} FROM ${accountTable} WHERE provider = ? AND provider_account_id = ?`,
        [provider, providerAccountId],
      );
      return raw === undefined ? undefined : accountFromSql(raw);
    },

    async listUsers({ search, after, limit }) {
      const where: string[] = [];
      const params: unknown[] = [];
      const said = search?.trim() ?? "";
      if (after !== undefined) {
        // `COLLATE "C"`: the same id order as the in-memory store, on any database.
        where.push('id COLLATE "C" > ?');
        params.push(after);
      }
      if (said !== "") {
        // `strpos`, so `%` and `_` in the search are only characters.
        where.push("(id = ? OR strpos(lower(email), ?) > 0 OR strpos(lower(name), ?) > 0)");
        params.push(said, said.toLowerCase(), said.toLowerCase());
      }
      const rows = await ask(
        sql,
        `SELECT ${USER_COLUMNS} FROM ${userTable}${
          where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`
        } ORDER BY id COLLATE "C" LIMIT ?`,
        [...params, limit + 1],
      );
      return pageOf(rows.map(userFromSql), limit);
    },

    async createUser(user, account) {
      if (account === undefined) {
        await add(
          `INSERT INTO ${userTable} (${USER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          userValues(user),
        );
        return;
      }
      // One statement, so one transaction: never a user without its sign-in method.
      const [, , ...credential] = accountValues(account);
      await add(
        `WITH created AS (
           INSERT INTO ${userTable} (${USER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
         )
         INSERT INTO ${accountTable} (${ACCOUNT_COLUMNS})
         SELECT ?::text, id, ?::text, ?::text, ?::text, ?::bigint, ?::bigint FROM created`,
        [...userValues(user), account.id, ...credential],
      );
    },

    async createAccount(account) {
      await add(
        `INSERT INTO ${accountTable} (${ACCOUNT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        accountValues(account),
      );
    },

    async verifyEmail(userId, at) {
      await ask(sql, `UPDATE ${userTable} SET email_verified = 1, updated_at = ? WHERE id = ?`, [
        at,
        userId,
      ]);
    },

    async removeOtherAccounts(userId, keep) {
      await ask(
        sql,
        `DELETE FROM ${accountTable}
         WHERE user_id = ? AND NOT (provider = ? AND provider_account_id = ?)`,
        [userId, keep.provider, keep.providerAccountId],
      );
    },
  };
}

/**
 * What the database said when a unique index refused a row, or `undefined` for
 * any other failure.
 *
 * @param error - What {@link ask} threw
 */
function uniqueViolation(error: unknown): string | undefined {
  if (!(error instanceof AuthStoreUnavailableError)) return undefined;
  const cause = error.cause as
    | { code?: unknown; errno?: unknown; constraint?: unknown; message?: unknown }
    | undefined;
  if (cause === undefined) return undefined;
  const said = `${String(cause.constraint ?? "")} ${String(cause.message ?? "")}`;
  const duplicate = cause.code === "23505" || cause.errno === "23505" || /duplicate key/.test(said);
  return duplicate ? said : undefined;
}

function userFromSql(raw: Record<string, unknown>): UserIdentityRow {
  return {
    id: String(raw["id"]),
    email: String(raw["email"] ?? ""),
    name: String(raw["name"] ?? ""),
    emailVerified: Number(raw["email_verified"]) === 1,
    status: raw["status"] === "suspended" ? "suspended" : "active",
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
    updatedAt: numberOrNull(raw["updated_at"]) ?? 0,
    extra: extraOf(raw["extra_json"]),
  };
}

function accountFromSql(raw: Record<string, unknown>): UserAccountRow {
  const hash = raw["password_hash"];
  return {
    id: String(raw["id"]),
    userId: String(raw["user_id"]),
    provider: String(raw["provider"]),
    providerAccountId: String(raw["provider_account_id"]),
    passwordHash: typeof hash === "string" ? hash : null,
    createdAt: numberOrNull(raw["created_at"]) ?? 0,
    updatedAt: numberOrNull(raw["updated_at"]) ?? 0,
  };
}

function extraOf(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
