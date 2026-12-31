/**
 * {@link SessionStore} on PostgreSQL. Rows are read by key when asked for; a
 * session found is kept in a bounded cache for at most 60 s, so a revocation on
 * another instance is seen within that, and an unknown id always reads the
 * database.
 *
 * The app's store is `oke.oke_sessions` / `oke.oke_refresh_tokens`; the Console
 * gives its own tables and connection.
 */

import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { SCOPE_CACHE_TTL_MS } from "./live-scopes.ts";
import {
  ACCESS_TTL_MS,
  AuthStoreUnavailableError,
  SESSION_TOUCH_INTERVAL_MS,
  type SessionStore,
} from "./sessions.ts";
import { ask, AUTH_PURGE_BATCH, numberOrNull, purgeEvery, stringList } from "./sql-rows.ts";
import { AUTH_TABLES, type RefreshTokenRow, type SessionRow } from "./tables.ts";

/** Physical tables of one session store. */
export interface SessionSqlTables {
  readonly sessions: string;
  readonly refresh: string;
}

/** The app's session tables. */
export const APP_SESSION_TABLES: SessionSqlTables = {
  sessions: engineRef(AUTH_TABLES.sessions),
  refresh: engineRef(AUTH_TABLES.refreshTokens),
};

/** Most sessions one instance keeps cached. */
export const SESSION_CACHE_MAX = 10_000;

const SESSION_COLUMNS =
  "id, plane, principal_id, family_id, revoked_at, created_at, expires_at, last_active_at, scopes, audience";
const REFRESH_COLUMNS = "id, session_id, family_id, hash, expires_at, used_at, revoked_at, tid";

/** Options for {@link createSqlSessionStore}. */
export interface SqlSessionStoreOptions {
  readonly tables?: SessionSqlTables;
  /** Cache cap. Default {@link SESSION_CACHE_MAX}. */
  readonly cacheMax?: number;
}

/**
 * Sessions on a SQL connection. The tables are made by the migration role.
 *
 * @param sql - Connection
 * @param options - Tables and cache cap
 */
export function createSqlSessionStore(
  sql: SqlConnection,
  options: SqlSessionStoreOptions = {},
): SessionStore {
  const { sessions, refresh } = options.tables ?? APP_SESSION_TABLES;
  const cacheMax = options.cacheMax ?? SESSION_CACHE_MAX;
  const cache = new Map<string, { readonly at: number; row: SessionRow }>();
  // A revocation that lands while a read is in flight must not be cached over.
  let epoch = 0;
  // Revocations still writing: a read made meanwhile waits for them.
  const writing = new Set<Promise<unknown>>();

  const forget = (matches: (row: SessionRow) => boolean): void => {
    epoch++;
    for (const [id, entry] of cache) if (matches(entry.row)) cache.delete(id);
  };

  const copy = (row: SessionRow): SessionRow => ({ ...row, scopes: [...row.scopes] });

  const purge = purgeEvery(async (before) => {
    const rows = await ask(
      sql,
      `WITH gone AS (
         DELETE FROM ${sessions} WHERE id IN (
           SELECT id FROM ${sessions} WHERE expires_at <= ? ORDER BY expires_at LIMIT ${AUTH_PURGE_BATCH}
         ) RETURNING id
       ), tokens AS (
         DELETE FROM ${refresh} WHERE session_id IN (SELECT id FROM gone)
       )
       SELECT id FROM gone`,
      [before],
    );
    return rows.length;
  });

  /** Revoke the families `where` selects in the sessions table. */
  async function revoke(
    where: string,
    params: readonly unknown[],
    at: number,
    matches: (row: SessionRow) => boolean,
    conn: SqlConnection = sql,
  ): Promise<readonly string[]> {
    forget(matches);
    const write = ask(
      conn,
      `WITH families AS (${where}), revoked AS (
         UPDATE ${sessions} SET revoked_at = ?
         WHERE family_id IN (SELECT family_id FROM families) AND revoked_at IS NULL
       ), tokens AS (
         UPDATE ${refresh} SET revoked_at = ?
         WHERE family_id IN (SELECT family_id FROM families) AND revoked_at IS NULL
       )
       SELECT family_id FROM families`,
      [...params, at, at],
    );
    writing.add(write);
    try {
      return (await write).map((row) => String(row["family_id"]));
    } finally {
      writing.delete(write);
      forget(matches);
    }
  }

  const principalFamilies = `SELECT DISTINCT family_id FROM ${sessions}
    WHERE plane = ? AND principal_id = ? AND revoked_at IS NULL`;

  async function insert(
    conn: SqlConnection,
    session: SessionRow,
    token: RefreshTokenRow,
  ): Promise<void> {
    await ask(
      conn,
      `WITH session AS (
         INSERT INTO ${sessions} (${SESSION_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
       )
       INSERT INTO ${refresh} (${REFRESH_COLUMNS})
       SELECT ?::text, id, ?::text, ?::text, ?::bigint, NULL, NULL, ?::text FROM session`,
      [
        session.id,
        session.plane,
        session.principalId,
        session.familyId,
        session.revokedAt,
        session.createdAt,
        session.expiresAt,
        session.lastActiveAt,
        JSON.stringify(session.scopes),
        session.audience ?? null,
        token.id,
        token.familyId,
        token.hash,
        token.expiresAt,
        token.tid ?? null,
      ],
    );
  }

  return {
    async find(sessionId, now, findOptions) {
      const hit = cache.get(sessionId);
      if (hit !== undefined && !findOptions?.fresh && now - hit.at < SCOPE_CACHE_TTL_MS) {
        return copy(hit.row);
      }
      if (writing.size > 0) await Promise.allSettled(writing);
      const started = epoch;
      const [raw] = await ask(sql, `SELECT ${SESSION_COLUMNS} FROM ${sessions} WHERE id = ?`, [
        sessionId,
      ]);
      cache.delete(sessionId);
      if (raw === undefined) return undefined;
      const row = sessionFromSql(raw);
      if (epoch === started) {
        cache.set(sessionId, { at: now, row });
        if (cache.size > cacheMax) cache.delete(cache.keys().next().value!);
      }
      return copy(row);
    },

    async findRefresh(hash) {
      const [raw] = await ask(
        sql,
        `SELECT t.id AS token_id, t.session_id, t.family_id AS token_family_id, t.hash,
                t.expires_at AS token_expires_at, t.used_at, t.revoked_at AS token_revoked_at, t.tid,
                s.id, s.plane, s.principal_id, s.family_id, s.revoked_at, s.created_at,
                s.expires_at, s.last_active_at, s.scopes, s.audience
         FROM ${refresh} t LEFT JOIN ${sessions} s ON s.id = t.session_id
         WHERE t.hash = ?`,
        [hash],
      );
      if (raw === undefined) return undefined;
      return {
        token: refreshFromSql({
          ...raw,
          id: raw["token_id"],
          family_id: raw["token_family_id"],
          expires_at: raw["token_expires_at"],
          revoked_at: raw["token_revoked_at"],
        }),
        session: raw["id"] === null ? undefined : sessionFromSql(raw),
      };
    },

    async issue(session, token, issueOptions) {
      const horizon = session.createdAt - Math.max(issueOptions.accessTtlMs, ACCESS_TTL_MS);
      await purge(session.createdAt, horizon);
      if (!issueOptions.single) {
        await insert(sql, session, token);
        return [];
      }
      // One session per principal: a lock makes two sign-ins take turns.
      const mine = (row: SessionRow): boolean =>
        row.plane === session.plane && row.principalId === session.principalId;
      const replace = async (conn: SqlConnection): Promise<readonly string[]> => {
        await ask(conn, "SELECT pg_advisory_xact_lock(hashtext(?))", [
          `oke.session:${session.plane}:${session.principalId}`,
        ]);
        const revoked = await revoke(
          principalFamilies,
          [session.plane, session.principalId],
          session.createdAt,
          mine,
          conn,
        );
        await insert(conn, session, token);
        return revoked;
      };
      try {
        return sql.transaction ? await sql.transaction(replace) : await replace(sql);
      } catch (error) {
        if (error instanceof AuthStoreUnavailableError) throw error;
        throw new AuthStoreUnavailableError(error);
      } finally {
        // Until the commit, another connection still reads the old session as
        // valid: what was cached meanwhile is dropped too.
        forget(mine);
      }
    },

    async rotate({ usedId, next, at, scopes }) {
      // One statement: a concurrent use of the same token waits on the row, then matches nothing.
      const rows = await ask(
        sql,
        `WITH used AS (
           UPDATE ${refresh} AS t SET used_at = ?, revoked_at = ?
           WHERE t.id = ? AND t.used_at IS NULL AND t.revoked_at IS NULL
             AND EXISTS (SELECT 1 FROM ${sessions} s WHERE s.id = t.session_id AND s.revoked_at IS NULL)
           RETURNING t.session_id, t.family_id, t.tid
         ), touched AS (
           UPDATE ${sessions} SET last_active_at = ?, scopes = ?
           WHERE id IN (SELECT session_id FROM used)
         )
         INSERT INTO ${refresh} (${REFRESH_COLUMNS})
         SELECT ?::text, session_id, family_id, ?::text, ?::bigint, NULL, NULL, tid FROM used
         RETURNING session_id`,
        [at, at, usedId, at, JSON.stringify(scopes), next.id, next.hash, next.expiresAt],
      );
      epoch++;
      cache.delete(next.sessionId);
      return rows.length > 0;
    },

    async touch(sessionId, at) {
      const hit = cache.get(sessionId);
      if (hit !== undefined) {
        // Set first: the next request on this instance does not write again.
        if (at - hit.row.lastActiveAt < SESSION_TOUCH_INTERVAL_MS) return;
        hit.row = { ...hit.row, lastActiveAt: at };
      }
      await ask(
        sql,
        `UPDATE ${sessions} SET last_active_at = ? WHERE id = ? AND last_active_at <= ?`,
        [at, sessionId, at - SESSION_TOUCH_INTERVAL_MS],
      );
    },

    async revokeFamily(familyId, at) {
      await revoke(
        "SELECT ?::text AS family_id",
        [familyId],
        at,
        (row) => row.familyId === familyId,
      );
    },

    revokePrincipal(plane, principalId, at) {
      return revoke(
        principalFamilies,
        [plane, principalId],
        at,
        (row) => row.plane === plane && row.principalId === principalId,
      );
    },

    revokeTenant(tenantId, userId, at, within) {
      return revoke(
        `SELECT DISTINCT t.family_id FROM ${refresh} t JOIN ${sessions} s ON s.id = t.session_id
         WHERE t.tid = ?${userId === undefined ? "" : " AND s.principal_id = ?"}`,
        userId === undefined ? [tenantId] : [tenantId, userId],
        at,
        // Which cached sessions are the tenant's is on the token rows: drop all.
        () => true,
        within,
      );
    },

    async list() {
      const rows = await ask(sql, `SELECT ${SESSION_COLUMNS} FROM ${sessions} ORDER BY created_at`);
      const tokens = await ask(
        sql,
        `SELECT ${REFRESH_COLUMNS} FROM ${refresh} ORDER BY expires_at`,
      );
      return { sessions: rows.map(sessionFromSql), refresh: tokens.map(refreshFromSql) };
    },
  };
}

function sessionFromSql(raw: Record<string, unknown>): SessionRow {
  const createdAt = numberOrNull(raw["created_at"]) ?? 0;
  const audience = raw["audience"];
  return {
    id: String(raw["id"]),
    plane: raw["plane"] as SessionRow["plane"],
    principalId: String(raw["principal_id"]),
    familyId: String(raw["family_id"]),
    revokedAt: numberOrNull(raw["revoked_at"]),
    createdAt,
    expiresAt: numberOrNull(raw["expires_at"]) ?? 0,
    lastActiveAt: numberOrNull(raw["last_active_at"]) ?? createdAt,
    scopes: stringList(raw["scopes"]),
    ...(typeof audience === "string" && audience.length > 0 ? { audience } : {}),
  };
}

function refreshFromSql(raw: Record<string, unknown>): RefreshTokenRow {
  const tid = raw["tid"];
  return {
    id: String(raw["id"]),
    sessionId: String(raw["session_id"]),
    familyId: String(raw["family_id"]),
    hash: String(raw["hash"]),
    expiresAt: numberOrNull(raw["expires_at"]) ?? 0,
    usedAt: numberOrNull(raw["used_at"]),
    revokedAt: numberOrNull(raw["revoked_at"]),
    ...(typeof tid === "string" && tid.length > 0 ? { tid } : {}),
  };
}
