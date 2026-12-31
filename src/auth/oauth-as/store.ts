/**
 * What the Authorization Server keeps: signing keys, codes, tokens and
 * consents. In memory without a SQL store, `okeOauthTables` with one
 * (`store-sql.ts`).
 *
 * Every write that uses something up is atomic: one caller wins, on every
 * instance, and the tokens it pays for are written with it.
 */

import { emitAuthChange } from "../live-scopes.ts";
import type {
  AccessTokenRow,
  AsRefreshTokenRow,
  AuthCodeRow,
  ConsentRow,
  SigningKeyRow,
} from "./tables.ts";

/** The two tokens one grant step writes. */
export interface TokenPairRows {
  readonly access: AccessTokenRow;
  readonly refresh: AsRefreshTokenRow;
}

/** Whose grants a revocation ends. */
export interface GrantMatch {
  readonly userId: string;
  /** Every client of the user without it. */
  readonly clientId?: string;
  /** Every resource without it. */
  readonly resource?: string;
}

/** A consent a user gives. */
export interface ConsentGrant {
  readonly userId: string;
  readonly clientId: string;
  readonly clientName: string | null;
  readonly resource: string;
  readonly scope: readonly string[];
  readonly now: number;
}

/** The Authorization Server's records. */
export interface AsStore {
  /** The key the issuer signs with, if it has one. */
  activeKey(issuer: string): Promise<SigningKeyRow | undefined>;
  /** Add an active key, unless the issuer already has one. */
  addKey(key: SigningKeyRow): Promise<void>;
  /** Stop signing with a key; its public half is published until `until`. */
  retireKey(kid: string, until: number): Promise<void>;
  /** The active key and the retired ones still published. */
  publishedKeys(issuer: string, now: number): Promise<readonly SigningKeyRow[]>;
  /** The public JWK of a published key. */
  publicKey(kid: string, now: number): Promise<Readonly<Record<string, string>> | undefined>;

  addCode(code: AuthCodeRow): Promise<void>;
  findCode(codeHash: string): Promise<AuthCodeRow | undefined>;
  /**
   * Use a code and write its tokens, atomically.
   *
   * @param keepUntil - How long the used code is kept to see a replay
   * @returns False when another caller had it, or it is gone or expired
   */
  redeemCode(id: string, pair: TokenPairRows, now: number, keepUntil: number): Promise<boolean>;

  findRefresh(hash: string): Promise<AsRefreshTokenRow | undefined>;
  /**
   * Use a refresh token and write the next pair, atomically.
   *
   * @returns False when it was already used, revoked or expired
   */
  rotateRefresh(usedId: string, pair: TokenPairRows, now: number): Promise<boolean>;
  /** Revoke every token of one grant. */
  revokeFamily(familyId: string, now: number): Promise<void>;

  /**
   * An access token by its `jti`. A SQL store may answer up to 60 s late about
   * another instance's revocation; `fresh` reads the row.
   */
  findAccess(
    id: string,
    now: number,
    options?: { readonly fresh?: boolean },
  ): Promise<AccessTokenRow | undefined>;

  findConsent(userId: string, clientId: string, resource: string): Promise<ConsentRow | undefined>;
  /** Add the scopes to the user's consent of the client, or give it anew. */
  grantConsent(grant: ConsentGrant): Promise<void>;
  /** The user's consents that are not revoked, oldest first. */
  listConsents(userId: string, resource: string): Promise<readonly ConsentRow[]>;
  /** Revoke consents, unused codes and tokens. */
  revokeGrants(match: GrantMatch, now: number): Promise<void>;
}

/**
 * Create an empty in-memory store (tests, apps with no SQL store).
 */
export function createMemoryAsStore(): AsStore {
  const keys = new Map<string, SigningKeyRow>();
  const codes = new Map<string, AuthCodeRow>();
  const access = new Map<string, AccessTokenRow>();
  const refresh = new Map<string, AsRefreshTokenRow>();
  const consents = new Map<string, ConsentRow>();
  const consentKey = (userId: string, clientId: string, resource: string): string =>
    JSON.stringify([userId, clientId, resource]);
  const published = (key: SigningKeyRow, now: number): boolean =>
    key.expiresAt === null || key.expiresAt > now;

  const purge = (now: number): void => {
    for (const rows of [codes, access, refresh]) {
      for (const [id, row] of rows) if (row.expiresAt <= now) rows.delete(id);
    }
    for (const [kid, key] of keys) if (!published(key, now)) keys.delete(kid);
  };
  const write = (pair: TokenPairRows): void => {
    access.set(pair.access.id, { ...pair.access });
    refresh.set(pair.refresh.id, { ...pair.refresh });
  };
  const revokeWhere = (
    matches: (row: AccessTokenRow | AsRefreshTokenRow) => boolean,
    at: number,
  ) => {
    const families = new Set<string>();
    for (const rows of [access, refresh] as Array<
      Map<string, AccessTokenRow | AsRefreshTokenRow>
    >) {
      for (const [id, row] of rows) {
        if (row.revokedAt !== null || !matches(row)) continue;
        rows.set(id, { ...row, revokedAt: at });
        families.add(row.familyId);
      }
    }
    for (const familyId of families) emitAuthChange({ kind: "session", familyId });
  };
  const matching =
    (match: GrantMatch) =>
    (row: { userId: string; clientId: string; resource: string }): boolean =>
      row.userId === match.userId &&
      (match.clientId === undefined || row.clientId === match.clientId) &&
      (match.resource === undefined || row.resource === match.resource);

  return {
    async activeKey(issuer) {
      for (const key of keys.values()) {
        if (key.issuer === issuer && key.expiresAt === null) return key;
      }
      return undefined;
    },
    async addKey(key) {
      for (const held of keys.values()) {
        if (held.issuer === key.issuer && held.expiresAt === null) return;
      }
      keys.set(key.kid, key);
    },
    async retireKey(kid, until) {
      const key = keys.get(kid);
      if (key && key.expiresAt === null) keys.set(kid, { ...key, expiresAt: until });
    },
    async publishedKeys(issuer, now) {
      return [...keys.values()].filter((key) => key.issuer === issuer && published(key, now));
    },
    async publicKey(kid, now) {
      const key = keys.get(kid);
      return key && published(key, now) ? key.publicJwk : undefined;
    },
    async addCode(code) {
      purge(code.createdAt);
      codes.set(code.id, { ...code });
    },
    async findCode(codeHash) {
      for (const code of codes.values()) if (code.codeHash === codeHash) return code;
      return undefined;
    },
    async redeemCode(id, pair, now, keepUntil) {
      const code = codes.get(id);
      if (!code || code.consumedAt !== null || code.expiresAt <= now) return false;
      codes.set(id, { ...code, consumedAt: now, expiresAt: keepUntil });
      write(pair);
      return true;
    },
    async findRefresh(hash) {
      for (const row of refresh.values()) if (row.hash === hash) return row;
      return undefined;
    },
    async rotateRefresh(usedId, pair, now) {
      const row = refresh.get(usedId);
      if (!row || row.usedAt !== null || row.revokedAt !== null || row.expiresAt <= now) {
        return false;
      }
      refresh.set(usedId, { ...row, usedAt: now, revokedAt: now });
      purge(now);
      write(pair);
      return true;
    },
    async revokeFamily(familyId, now) {
      revokeWhere((row) => row.familyId === familyId, now);
    },
    async findAccess(id) {
      return access.get(id);
    },
    async findConsent(userId, clientId, resource) {
      return consents.get(consentKey(userId, clientId, resource));
    },
    async grantConsent({ now, ...grant }) {
      const key = consentKey(grant.userId, grant.clientId, grant.resource);
      const held = consents.get(key);
      const kept = held && held.revokedAt === null ? held.scope : [];
      consents.set(key, {
        ...grant,
        scope: [...new Set([...kept, ...grant.scope])],
        grantedAt: held && held.revokedAt === null ? held.grantedAt : now,
        updatedAt: now,
        revokedAt: null,
      });
    },
    async listConsents(userId, resource) {
      return [...consents.values()]
        .filter((c) => c.userId === userId && c.resource === resource && c.revokedAt === null)
        .sort((a, b) => a.grantedAt - b.grantedAt);
    },
    async revokeGrants(match, now) {
      const matches = matching(match);
      for (const [key, consent] of consents) {
        if (consent.revokedAt === null && matches(consent)) {
          consents.set(key, { ...consent, revokedAt: now, updatedAt: now });
        }
      }
      for (const [id, code] of codes) if (matches(code)) codes.delete(id);
      revokeWhere(matches, now);
    },
  };
}
