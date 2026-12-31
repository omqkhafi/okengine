/**
 * {@link AsStore} on the `oke.oke_oauth_*` tables. Using a code or a refresh
 * token is one statement that also writes the new pair, so two instances
 * cannot both use it and a crash never leaves the client without a token.
 */

import { engineRef } from "../../drivers/engine-schema.ts";
import type { SqlConnection } from "../../drivers/types.ts";
import { emitAuthChange, SCOPE_CACHE_TTL_MS } from "../live-scopes.ts";
import { ask, AUTH_PURGE_BATCH, numberOrNull, purgeEvery } from "../sql-rows.ts";
import type { AsStore, GrantMatch, TokenPairRows } from "./store.ts";
import {
  OAUTH_AS_TABLES,
  type AccessTokenRow,
  type AsRefreshTokenRow,
  type AuthCodeRow,
  type ConsentRow,
  type SigningKeyRow,
} from "./tables.ts";

const KEY_COLUMNS = "kid, issuer, public_jwk, private_key, created_at, expires_at";
const CODE_COLUMNS =
  "id, code_hash, family_id, user_id, client_id, redirect_uri, resource, scope, code_challenge, expires_at, consumed_at, created_at";
const ACCESS_COLUMNS =
  "id, family_id, user_id, client_id, resource, scope, jkt, expires_at, revoked_at, created_at";
const REFRESH_COLUMNS =
  "id, family_id, user_id, client_id, resource, scope, jkt, hash, expires_at, used_at, revoked_at";
const CONSENT_COLUMNS =
  "user_id, client_id, client_name, resource, scope, granted_at, updated_at, revoked_at";

/** Rows cached per store. */
const CACHE_MAX = 10_000;

/**
 * The Authorization Server's records on a SQL connection. The tables are made
 * by the migration role.
 *
 * @param sql - Connection
 */
export function createSqlAsStore(sql: SqlConnection): AsStore {
  const keys = engineRef(OAUTH_AS_TABLES.signingKeys);
  const codes = engineRef(OAUTH_AS_TABLES.authCodes);
  const access = engineRef(OAUTH_AS_TABLES.accessTokens);
  const refresh = engineRef(OAUTH_AS_TABLES.refreshTokens);
  const consents = engineRef(OAUTH_AS_TABLES.consents);

  // The session cache rule: another instance's change shows within 60 s, this
  // one's at once.
  const accessCache = new Map<string, { readonly at: number; readonly row: AccessTokenRow }>();
  const keyCache = new Map<string, { readonly at: number; readonly row: SigningKeyRow }>();
  let epoch = 0;
  const writing = new Set<Promise<unknown>>();

  const purges = [codes, access, refresh, keys].map((table) => {
    const id = table === keys ? "kid" : "id";
    return purgeEvery(async (before) => {
      const rows = await ask(
        sql,
        `DELETE FROM ${table} WHERE ${id} IN (
           SELECT ${id} FROM ${table} WHERE expires_at <= ? ORDER BY expires_at LIMIT ${AUTH_PURGE_BATCH}
         ) RETURNING ${id}`,
        [before],
      );
      return rows.length;
    });
  });
  const purge = async (now: number): Promise<void> => {
    for (const run of purges) await run(now, now);
  };

  /**
   * Revoke the tokens `where` selects. Run again until a pass finds nothing: a
   * rotation committing during a pass writes rows that pass could not see.
   */
  async function revokeTokens(where: string, params: readonly unknown[], at: number) {
    const families = new Set<string>();
    epoch++;
    const write = (async () => {
      for (let pass = 0; ; pass++) {
        const rows = await ask(
          sql,
          `WITH tokens AS (
             UPDATE ${access} SET revoked_at = ? WHERE ${where} AND revoked_at IS NULL
             RETURNING family_id
           ), grants AS (
             UPDATE ${refresh} SET revoked_at = ? WHERE ${where} AND revoked_at IS NULL
             RETURNING family_id
           )
           SELECT family_id FROM tokens UNION SELECT family_id FROM grants`,
          [at, ...params, at, ...params],
        );
        for (const row of rows) families.add(String(row["family_id"]));
        if (rows.length === 0 && pass > 0) return;
      }
    })();
    writing.add(write);
    try {
      await write;
    } finally {
      writing.delete(write);
      epoch++;
      for (const [id, entry] of accessCache) {
        if (families.has(entry.row.familyId)) accessCache.delete(id);
      }
      for (const familyId of families) emitAuthChange({ kind: "session", familyId });
    }
  }

  /** One statement that marks a row used and writes the pair, only if it marked it. */
  async function spend(
    mark: string,
    markParams: readonly unknown[],
    pair: TokenPairRows,
  ): Promise<boolean> {
    const a = pair.access;
    const r = pair.refresh;
    const rows = await ask(
      sql,
      `WITH used AS (${mark}), token AS (
         INSERT INTO ${access} (${ACCESS_COLUMNS})
         SELECT ?::text, ?::text, ?::text, ?::text, ?::text, ?::text, ?::text, ?::bigint, NULL, ?::bigint FROM used
       )
       INSERT INTO ${refresh} (${REFRESH_COLUMNS})
       SELECT ?::text, ?::text, ?::text, ?::text, ?::text, ?::text, ?::text, ?::text, ?::bigint, NULL, NULL FROM used
       RETURNING id`,
      [
        ...markParams,
        a.id,
        a.familyId,
        a.userId,
        a.clientId,
        a.resource,
        a.scope.join(" "),
        a.jkt,
        a.expiresAt,
        a.createdAt,
        r.id,
        r.familyId,
        r.userId,
        r.clientId,
        r.resource,
        r.scope.join(" "),
        r.jkt,
        r.hash,
        r.expiresAt,
      ],
    );
    return rows.length > 0;
  }

  return {
    async activeKey(issuer) {
      const [raw] = await ask(
        sql,
        `SELECT ${KEY_COLUMNS} FROM ${keys} WHERE issuer = ? AND expires_at IS NULL`,
        [issuer],
      );
      return raw === undefined ? undefined : keyFromSql(raw);
    },

    async addKey(key) {
      // The partial unique index lets one of two instances starting together in.
      await ask(
        sql,
        `INSERT INTO ${keys} (${KEY_COLUMNS}) VALUES (?, ?, ?, ?, ?, NULL)
         ON CONFLICT DO NOTHING`,
        [key.kid, key.issuer, JSON.stringify(key.publicJwk), key.privateKey, key.createdAt],
      );
    },

    async retireKey(kid, until) {
      await ask(sql, `UPDATE ${keys} SET expires_at = ? WHERE kid = ? AND expires_at IS NULL`, [
        until,
        kid,
      ]);
      keyCache.delete(kid);
    },

    async publishedKeys(issuer, now) {
      const rows = await ask(
        sql,
        `SELECT ${KEY_COLUMNS} FROM ${keys}
         WHERE issuer = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, kid`,
        [issuer, now],
      );
      return rows.map(keyFromSql);
    },

    async publicKey(kid, now) {
      let hit = keyCache.get(kid);
      if (hit === undefined || now - hit.at >= SCOPE_CACHE_TTL_MS) {
        const [raw] = await ask(sql, `SELECT ${KEY_COLUMNS} FROM ${keys} WHERE kid = ?`, [kid]);
        keyCache.delete(kid);
        if (raw === undefined) return undefined;
        hit = { at: now, row: keyFromSql(raw) };
        keyCache.set(kid, hit);
      }
      const { expiresAt, publicJwk } = hit.row;
      return expiresAt === null || expiresAt > now ? publicJwk : undefined;
    },

    async addCode(code) {
      await purge(code.createdAt);
      await ask(
        sql,
        `INSERT INTO ${codes} (${CODE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          code.id,
          code.codeHash,
          code.familyId,
          code.userId,
          code.clientId,
          code.redirectUri,
          code.resource,
          code.scope.join(" "),
          code.codeChallenge,
          code.expiresAt,
          code.consumedAt,
          code.createdAt,
        ],
      );
    },

    async findCode(codeHash) {
      const [raw] = await ask(sql, `SELECT ${CODE_COLUMNS} FROM ${codes} WHERE code_hash = ?`, [
        codeHash,
      ]);
      return raw === undefined ? undefined : codeFromSql(raw);
    },

    redeemCode(id, pair, now, keepUntil) {
      return spend(
        `UPDATE ${codes} SET consumed_at = ?, expires_at = ?
         WHERE id = ? AND consumed_at IS NULL AND expires_at > ? RETURNING id`,
        [now, keepUntil, id, now],
        pair,
      );
    },

    async findRefresh(hash) {
      const [raw] = await ask(sql, `SELECT ${REFRESH_COLUMNS} FROM ${refresh} WHERE hash = ?`, [
        hash,
      ]);
      return raw === undefined ? undefined : refreshFromSql(raw);
    },

    async rotateRefresh(usedId, pair, now) {
      await purge(now);
      return spend(
        `UPDATE ${refresh} SET used_at = ?, revoked_at = ?
         WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? RETURNING id`,
        [now, now, usedId, now],
        pair,
      );
    },

    async revokeFamily(familyId, now) {
      await revokeTokens("family_id = ?", [familyId], now);
    },

    async findAccess(id, now, options) {
      const hit = accessCache.get(id);
      if (hit !== undefined && !options?.fresh && now - hit.at < SCOPE_CACHE_TTL_MS) {
        return hit.row;
      }
      if (writing.size > 0) await Promise.allSettled(writing);
      const started = epoch;
      const [raw] = await ask(sql, `SELECT ${ACCESS_COLUMNS} FROM ${access} WHERE id = ?`, [id]);
      accessCache.delete(id);
      if (raw === undefined) return undefined;
      const row = accessFromSql(raw);
      // A revocation that landed while the row was read is not cached over.
      if (epoch === started) {
        accessCache.set(id, { at: now, row });
        if (accessCache.size > CACHE_MAX) accessCache.delete(accessCache.keys().next().value!);
      }
      return row;
    },

    async findConsent(userId, clientId, resource) {
      const [raw] = await ask(
        sql,
        `SELECT ${CONSENT_COLUMNS} FROM ${consents}
         WHERE user_id = ? AND client_id = ? AND resource = ?`,
        [userId, clientId, resource],
      );
      return raw === undefined ? undefined : consentFromSql(raw);
    },

    async grantConsent(grant) {
      await ask(
        sql,
        `INSERT INTO ${consents} AS held (id, ${CONSENT_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (user_id, client_id, resource) DO UPDATE SET
           client_name = excluded.client_name,
           scope = CASE WHEN held.revoked_at IS NULL THEN array_to_string(ARRAY(
             SELECT DISTINCT s FROM unnest(string_to_array(held.scope || ' ' || excluded.scope, ' ')) AS s
             WHERE s <> ''
           ), ' ') ELSE excluded.scope END,
           granted_at = CASE WHEN held.revoked_at IS NULL THEN held.granted_at ELSE excluded.granted_at END,
           updated_at = excluded.updated_at,
           revoked_at = NULL`,
        [
          crypto.randomUUID(),
          grant.userId,
          grant.clientId,
          grant.clientName,
          grant.resource,
          grant.scope.join(" "),
          grant.now,
          grant.now,
        ],
      );
    },

    async listConsents(userId, resource) {
      const rows = await ask(
        sql,
        `SELECT ${CONSENT_COLUMNS} FROM ${consents}
         WHERE user_id = ? AND resource = ? AND revoked_at IS NULL ORDER BY granted_at, client_id`,
        [userId, resource],
      );
      return rows.map(consentFromSql);
    },

    async revokeGrants(match, now) {
      const { where, params } = matching(match);
      await ask(
        sql,
        `UPDATE ${consents} SET revoked_at = ?, updated_at = ? WHERE ${where} AND revoked_at IS NULL`,
        [now, now, ...params],
      );
      // Codes first: one exchanged just before this is caught with the tokens.
      await ask(sql, `DELETE FROM ${codes} WHERE ${where}`, params);
      await revokeTokens(where, params, now);
    },
  };
}

function matching(match: GrantMatch): { where: string; params: unknown[] } {
  const where = ["user_id = ?"];
  const params: unknown[] = [match.userId];
  if (match.clientId !== undefined) {
    where.push("client_id = ?");
    params.push(match.clientId);
  }
  if (match.resource !== undefined) {
    where.push("resource = ?");
    params.push(match.resource);
  }
  return { where: where.join(" AND "), params };
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number => numberOrNull(value) ?? 0;
const scopes = (value: unknown): string[] =>
  String(value ?? "")
    .split(" ")
    .filter(Boolean);

function keyFromSql(raw: Record<string, unknown>): SigningKeyRow {
  return {
    kid: String(raw["kid"]),
    issuer: String(raw["issuer"]),
    publicJwk: JSON.parse(String(raw["public_jwk"])) as Record<string, string>,
    privateKey: String(raw["private_key"]),
    createdAt: num(raw["created_at"]),
    expiresAt: numberOrNull(raw["expires_at"]),
  };
}

function codeFromSql(raw: Record<string, unknown>): AuthCodeRow {
  return {
    id: String(raw["id"]),
    codeHash: String(raw["code_hash"]),
    familyId: String(raw["family_id"]),
    userId: String(raw["user_id"]),
    clientId: String(raw["client_id"]),
    redirectUri: String(raw["redirect_uri"]),
    resource: String(raw["resource"]),
    scope: scopes(raw["scope"]),
    codeChallenge: String(raw["code_challenge"]),
    expiresAt: num(raw["expires_at"]),
    consumedAt: numberOrNull(raw["consumed_at"]),
    createdAt: num(raw["created_at"]),
  };
}

function accessFromSql(raw: Record<string, unknown>): AccessTokenRow {
  return {
    id: String(raw["id"]),
    familyId: String(raw["family_id"]),
    userId: String(raw["user_id"]),
    clientId: String(raw["client_id"]),
    resource: String(raw["resource"]),
    scope: scopes(raw["scope"]),
    jkt: text(raw["jkt"]),
    expiresAt: num(raw["expires_at"]),
    revokedAt: numberOrNull(raw["revoked_at"]),
    createdAt: num(raw["created_at"]),
  };
}

function refreshFromSql(raw: Record<string, unknown>): AsRefreshTokenRow {
  return {
    id: String(raw["id"]),
    familyId: String(raw["family_id"]),
    userId: String(raw["user_id"]),
    clientId: String(raw["client_id"]),
    resource: String(raw["resource"]),
    scope: scopes(raw["scope"]),
    jkt: text(raw["jkt"]),
    hash: String(raw["hash"]),
    expiresAt: num(raw["expires_at"]),
    usedAt: numberOrNull(raw["used_at"]),
    revokedAt: numberOrNull(raw["revoked_at"]),
  };
}

function consentFromSql(raw: Record<string, unknown>): ConsentRow {
  return {
    userId: String(raw["user_id"]),
    clientId: String(raw["client_id"]),
    clientName: text(raw["client_name"]),
    resource: String(raw["resource"]),
    scope: scopes(raw["scope"]),
    grantedAt: num(raw["granted_at"]),
    updatedAt: num(raw["updated_at"]),
    revokedAt: numberOrNull(raw["revoked_at"]),
  };
}
