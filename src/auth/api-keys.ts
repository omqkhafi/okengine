/**
 * API keys are first-class principals with attenuation.
 *
 * A key can never exceed the permissions of whoever created it.
 * The raw secret is returned exactly once on create / rotate.
 * Hash is HMAC-SHA-256 with the auth pepper (gate.auth.secret).
 *
 * @see docs/spec/console.md §3.3 · §9.14
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { engineRef } from "../drivers/engine-schema.ts";
import type { SqlConnection } from "../drivers/types.ts";
import { parseDurationMs } from "../elements/clock/duration.ts";
import { assertAttenuated } from "./attenuation.ts";
import { emitAuthChange, narrowTo, SCOPE_CACHE_TTL_MS } from "./live-scopes.ts";
import type { AuthPlane } from "./planes.ts";
import { stringList } from "./sql-rows.ts";
import { AUTH_TABLES, type ApiKeyRow } from "./tables.ts";
import { newId } from "../kernel/new-id.ts";

/** Capability / Manifest resource for `fx.auth` key methods. */
export const AUTH_API_KEYS_RESOURCE = "auth:api-keys";

/** Default HMAC pepper when no `gate.auth.secret` is bound (tests). */
const DEFAULT_PEPPER = "oke.api-key";

/** Options when creating an API key. */
export interface CreateApiKeyOptions {
  readonly plane: AuthPlane;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly creatorId: string;
  /**
   * What the creator holds outside any tenant role. Stored with the key; a
   * scope of a tenant key outside it lasts only as long as the role gives it.
   */
  readonly creatorScopes: ReadonlySet<string> | Iterable<string>;
  /** What the creator can give now — the attenuation ceiling. Default: `creatorScopes`. */
  readonly ceiling?: ReadonlySet<string> | Iterable<string>;
  readonly expiresAt?: number | null;
  readonly rateLimit?: { max: number; per: string } | null;
  readonly ipAllowlist?: readonly string[];
  /** The tenant the key belongs to. It works there only. */
  readonly tenantId?: string | null;
  /** Injectable id / secret / hash (tests). */
  readonly id?: string;
  readonly secret?: string;
  readonly hash?: string;
  readonly now?: () => number;
  /** HMAC pepper override (defaults to store pepper). */
  readonly pepper?: string;
}

/** Patch for {@link updateApiKey}. */
export interface UpdateApiKeyOptions {
  readonly name?: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: number | null;
  readonly rateLimit?: { max: number; per: string } | null;
  readonly ipAllowlist?: readonly string[];
  /** Ceiling for scope changes (stored creatorScopes ∩ live scopes). */
  readonly ceiling: ReadonlySet<string> | Iterable<string>;
}

/** Result of key creation — secret shown exactly once. */
export interface CreatedApiKey {
  readonly row: ApiKeyRow;
  /** Raw secret — shown exactly once. */
  readonly secret: string;
}

/** Public key row returned by `fx.auth.listApiKeys` (never includes hash). */
export interface ApiKeyPublicRow {
  readonly id: string;
  readonly name: string;
  readonly plane: AuthPlane;
  readonly scopes: readonly string[];
  /** The tenant the key works in, or `null` for a key of no tenant. */
  readonly tenantId: string | null;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
  readonly rateLimit: { max: number; per: string } | null;
  readonly ipAllowlist: readonly string[];
}

/** The fields of a key that can change after it was made. */
export type ApiKeyChange = Partial<
  Pick<
    ApiKeyRow,
    "hash" | "name" | "scopes" | "expiresAt" | "rateLimit" | "ipAllowlist" | "revokedAt"
  >
>;

/**
 * API key store — in-memory Map, optionally HMAC-peppered.
 * SQL persist is a write-through adapter bound at boot.
 */
export interface ApiKeyStore {
  keys: Map<string, ApiKeyRow>;
  /** HMAC pepper (`gate.auth.secret`). */
  pepper?: string;
  /** Optional write-through persist (SQL). */
  persist?: (row: ApiKeyRow) => void | Promise<void>;
  /**
   * Write the named fields of one key that is not revoked, and answer with the
   * row the table then holds, or `null` when there is no such key. A change
   * goes through this so an older copy in this process cannot undo another
   * process's rotation, narrowing or revocation.
   */
  patch?: (id: string, change: ApiKeyChange) => Promise<ApiKeyRow | null>;
  /**
   * Reload rows from the durable table. `oke dev` keeps Console and the app
   * in separate processes; a miss on an `oke_` secret refreshes this cache.
   */
  reload?: () => void | Promise<void>;
  /**
   * Record a use and answer with the durable row's hash, scopes and
   * revocation. A use writes nothing else, so a stale copy in this process
   * cannot undo a rotation or a narrowing made in another one.
   */
  touch?: (row: ApiKeyRow) => Promise<Pick<ApiKeyRow, "hash" | "scopes" | "revokedAt">>;
  /** When `reload` last ran (epoch ms). A key revoked in another process shows within 60 s. */
  reloadedAt?: number;
  /** Sliding-window hits for per-key rateLimit (subject = key id). */
  rateHits?: Map<string, number[]>;
}

/** Options for {@link createApiKeyStore}. */
export interface CreateApiKeyStoreOptions {
  readonly pepper?: string;
  readonly persist?: (row: ApiKeyRow) => void | Promise<void>;
}

/**
 * Create an empty API key store.
 *
 * @param options - Optional HMAC pepper / persist hook
 */
export function createApiKeyStore(options: CreateApiKeyStoreOptions = {}): ApiKeyStore {
  return {
    keys: new Map(),
    ...(options.pepper !== undefined ? { pepper: options.pepper } : {}),
    ...(options.persist !== undefined ? { persist: options.persist } : {}),
  };
}

/**
 * HMAC-SHA-256 hex of an API key secret.
 *
 * @param secret - Raw secret
 * @param pepper - HMAC key (`gate.auth.secret`); defaults to a test pepper
 */
export async function hashApiKeySecret(
  secret: string,
  pepper: string = DEFAULT_PEPPER,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(secret));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function persistRow(store: ApiKeyStore, row: ApiKeyRow): Promise<void> {
  await store.persist?.(row);
}

/**
 * Write `change` to one key: only those fields where the store can, else the
 * whole row.
 *
 * @returns The row as it now is, or `null` when the key is gone or revoked
 */
async function writeChange(
  store: ApiKeyStore,
  row: ApiKeyRow,
  change: ApiKeyChange,
): Promise<ApiKeyRow | null> {
  if (!store.patch) {
    Object.assign(row, change);
    await persistRow(store, row);
  } else {
    const kept = await store.patch(row.id, change);
    if (!kept) {
      await store.reload?.();
      return null;
    }
    Object.assign(row, kept);
  }
  store.keys.set(row.id, row);
  return row;
}

/**
 * Create an API key attenuated to the creator's scopes.
 *
 * @param store - Key store
 * @param options - Key fields + creator ceiling
 */
export async function createApiKey(
  store: ApiKeyStore,
  options: CreateApiKeyOptions,
): Promise<CreatedApiKey> {
  const creatorScopes = [...options.creatorScopes];
  assertAttenuated(options.ceiling ?? creatorScopes, options.scopes, "api key");

  const now = options.now ?? (() => Date.now());
  const id = options.id ?? newId();
  const secret = options.secret ?? `oke_${id.replace(/-/g, "")}_${randomSecret()}`;
  const pepper = options.pepper ?? store.pepper ?? DEFAULT_PEPPER;
  const hash = options.hash ?? (await hashApiKeySecret(secret, pepper));

  const row: ApiKeyRow = {
    id,
    plane: options.plane,
    hash,
    name: options.name,
    scopes: [...options.scopes],
    expiresAt: options.expiresAt ?? null,
    rateLimit: options.rateLimit ?? null,
    ipAllowlist: [...(options.ipAllowlist ?? [])],
    creatorId: options.creatorId,
    creatorScopes,
    createdAt: now(),
    lastUsedAt: null,
    revokedAt: null,
    ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
  };
  store.keys.set(id, row);
  await persistRow(store, row);
  return { row, secret };
}

/** Resolve a stored hostname to addresses (injected in tests). */
export type AllowlistLookup = (host: string) => Promise<readonly string[]>;

/** Options for {@link authenticateApiKey}. */
export interface AuthenticateApiKeyOptions {
  readonly now?: () => number;
  /** Client IP for allowlist enforcement. */
  readonly ip?: string;
  /** Hostname → A/AAAA (defaults to system DNS). */
  readonly lookup?: AllowlistLookup;
}

/**
 * Resolve a key by raw secret; enforces expiry, revocation, and allowlist.
 *
 * @param store - Key store
 * @param secret - Raw secret
 * @param nowOrOptions - Clock, or clock + client IP
 */
export async function authenticateApiKey(
  store: ApiKeyStore,
  secret: string,
  nowOrOptions: (() => number) | AuthenticateApiKeyOptions = () => Date.now(),
): Promise<ApiKeyRow | null> {
  const options: AuthenticateApiKeyOptions =
    typeof nowOrOptions === "function" ? { now: nowOrOptions } : nowOrOptions;
  const now = options.now ?? (() => Date.now());
  const pepper = store.pepper ?? DEFAULT_PEPPER;
  const hash = await hashApiKeySecret(secret, pepper);
  // The durable table is the source. Another process may have revoked or edited
  // a key, so a hit is re-read once the last read is a cache lifetime old.
  const stale =
    store.reload !== undefined && now() - (store.reloadedAt ?? -Infinity) >= SCOPE_CACHE_TTL_MS;
  let row = stale ? undefined : matchApiKeyHash(store, hash);
  if (!row && secret.startsWith("oke_") && store.reload) {
    store.reloadedAt = now();
    try {
      await store.reload();
    } catch {
      // Durable read missed — the in-memory miss still stands.
    }
    row = matchApiKeyHash(store, hash);
  }
  if (!row) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt !== null && row.expiresAt <= now()) return null;
  if (row.ipAllowlist.length > 0) {
    const allowed = await allowlistAllowsIp(row.ipAllowlist, options.ip, options.lookup);
    if (!allowed) return null;
  }
  if (row.rateLimit && !takeKeyRate(store, row.id, row.rateLimit, now())) return null;
  row.lastUsedAt = now();
  if (!store.touch) {
    await persistRow(store, row);
    return row;
  }
  const kept = await store.touch(row);
  row.scopes = kept.scopes;
  row.revokedAt = kept.revokedAt;
  row.hash = kept.hash;
  return kept.revokedAt === null && kept.hash === hash ? row : null;
}

function matchApiKeyHash(store: ApiKeyStore, hash: string): ApiKeyRow | undefined {
  for (const row of store.keys.values()) {
    if (row.hash === hash) return row;
  }
  return undefined;
}

/**
 * List keys created by `creatorId` (includes revoked rows for audit).
 *
 * @param store - Key store
 * @param creatorId - Issuer id
 */
export function listApiKeys(store: ApiKeyStore, creatorId: string): ApiKeyRow[] {
  return [...store.keys.values()]
    .filter((row) => row.creatorId === creatorId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Load one key by id.
 *
 * @param store - Key store
 * @param id - Key id
 */
export function getApiKey(store: ApiKeyStore, id: string): ApiKeyRow | undefined {
  return store.keys.get(id);
}

/**
 * Revoke an API key — irreversible. The row remains for audit / hygiene.
 *
 * @param store - Key store
 * @param id - Key id
 * @param now - Clock
 */
export async function revokeApiKey(
  store: ApiKeyStore,
  id: string,
  now: () => number = () => Date.now(),
): Promise<ApiKeyRow | null> {
  await store.reload?.();
  const row = store.keys.get(id);
  if (!row || row.revokedAt !== null) return null;
  const revoked = await writeChange(store, row, { revokedAt: now() });
  if (revoked) emitAuthChange({ kind: "key", keyId: id });
  return revoked;
}

/**
 * Revoke every user-plane key a user made, and wait until that is written.
 *
 * @param store - Key store
 * @param userId - Creator
 * @param now - Clock
 */
export async function revokeUserApiKeys(
  store: ApiKeyStore,
  userId: string,
  now: () => number = () => Date.now(),
): Promise<void> {
  // Another process may have made one.
  await store.reload?.();
  for (const row of store.keys.values()) {
    if (row.plane !== "user" || row.creatorId !== userId || row.revokedAt !== null) continue;
    if (await writeChange(store, row, { revokedAt: now() })) {
      emitAuthChange({ kind: "key", keyId: row.id });
    }
  }
}

/**
 * Revoke the API keys of a tenant: those `userId` made for it, or all of them.
 * With `within`, the table is written on that transaction and the returned
 * work brings this process up to date after the commit.
 *
 * @param store - Key store
 * @param tenantId - Tenant of the keys
 * @param userId - Creator (user plane), or every key of the tenant
 * @param at - Revocation time
 * @param within - Open SQL transaction
 */
export async function revokeTenantApiKeys(
  store: ApiKeyStore,
  tenantId: string,
  userId: string | undefined,
  at: number,
  within?: SqlConnection,
): Promise<() => Promise<void>> {
  if (within) {
    await within.query(
      `UPDATE ${engineRef(AUTH_TABLES.apiKeys)} SET revoked_at = ?
       WHERE tenant_id = ? AND revoked_at IS NULL${
         userId === undefined ? "" : " AND plane = 'user' AND creator_id = ?"
       }`,
      userId === undefined ? [at, tenantId] : [at, tenantId, userId],
    );
  }
  return async () => {
    if (!within) await store.reload?.();
    for (const row of store.keys.values()) {
      if (row.tenantId !== tenantId || row.revokedAt !== null) continue;
      if (userId !== undefined && (row.plane !== "user" || row.creatorId !== userId)) continue;
      // `within` already wrote the table, unless this store is not on it.
      if (within && store.patch) row.revokedAt = at;
      else await writeChange(store, row, { revokedAt: at });
      emitAuthChange({ kind: "key", keyId: row.id });
    }
  };
}

/**
 * What a member's kept keys (`keepKeys`) may still do once the membership is
 * gone: the scopes the role did not give at that moment stay dropped.
 * With `within`, the table is written on that transaction and the returned
 * work brings this process up to date after the commit.
 *
 * @param store - Key store
 * @param tenantId - Tenant of the keys
 * @param userId - Creator (user plane)
 * @param roleScopes - What the member's role gave
 * @param within - Open SQL transaction
 */
export async function narrowTenantApiKeys(
  store: ApiKeyStore,
  tenantId: string,
  userId: string,
  roleScopes: readonly string[],
  within?: SqlConnection,
): Promise<() => Promise<void>> {
  const narrowed = (row: Pick<ApiKeyRow, "scopes" | "creatorScopes">): string[] =>
    narrowTo(row.scopes, [...row.creatorScopes, ...roleScopes]);
  if (within) {
    const table = engineRef(AUTH_TABLES.apiKeys);
    const rows = await within.query(
      `SELECT id, scopes, creator_scopes FROM ${table}
       WHERE tenant_id = ? AND plane = 'user' AND creator_id = ? AND revoked_at IS NULL`,
      [tenantId, userId],
    );
    for (const raw of rows) {
      const scopes = stringList(raw["scopes"]);
      const next = narrowed({ scopes, creatorScopes: stringList(raw["creator_scopes"]) });
      if (next.length === scopes.length) continue;
      await within.query(`UPDATE ${table} SET scopes = ? WHERE id = ?`, [
        JSON.stringify(next),
        raw["id"],
      ]);
    }
  }
  return async () => {
    if (!within) await store.reload?.();
    for (const row of store.keys.values()) {
      if (row.tenantId !== tenantId || row.revokedAt !== null) continue;
      if (row.plane !== "user" || row.creatorId !== userId) continue;
      const next = narrowed(row);
      if (next.length === row.scopes.length) continue;
      if (within) row.scopes = next;
      else await writeChange(store, row, { scopes: next });
      emitAuthChange({ kind: "key", keyId: row.id });
    }
  };
}

/**
 * Rotate an API key secret — new value shown exactly once; old hash dies.
 *
 * @param store - Key store
 * @param id - Key id
 * @param options - Optional secret override / clock
 */
export async function rotateApiKey(
  store: ApiKeyStore,
  id: string,
  options: {
    readonly secret?: string;
    readonly now?: () => number;
    readonly pepper?: string;
  } = {},
): Promise<CreatedApiKey | null> {
  await store.reload?.();
  const row = store.keys.get(id);
  if (!row || row.revokedAt !== null) return null;
  const secret = options.secret ?? `oke_${id.replace(/-/g, "")}_${randomSecret()}`;
  const pepper = options.pepper ?? store.pepper ?? DEFAULT_PEPPER;
  const hash = await hashApiKeySecret(secret, pepper);
  const rotated = await writeChange(store, row, { hash });
  return rotated ? { row: rotated, secret } : null;
}

/**
 * Update key metadata. Scope changes re-run {@link assertAttenuated}.
 *
 * @param store - Key store
 * @param id - Key id
 * @param options - Patch + attenuation ceiling
 */
export async function updateApiKey(
  store: ApiKeyStore,
  id: string,
  options: UpdateApiKeyOptions,
): Promise<ApiKeyRow | null> {
  if (options.scopes !== undefined) {
    assertAttenuated(options.ceiling, options.scopes, "api key");
  }
  await store.reload?.();
  const row = store.keys.get(id);
  if (!row || row.revokedAt !== null) return null;
  const updated = await writeChange(store, row, {
    ...(options.scopes !== undefined ? { scopes: [...options.scopes] } : {}),
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
    ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit } : {}),
    ...(options.ipAllowlist !== undefined ? { ipAllowlist: [...options.ipAllowlist] } : {}),
  });
  if (updated) emitAuthChange({ kind: "key", keyId: id });
  return updated;
}

/**
 * Public projection of a key row (no hash / creatorScopes).
 *
 * @param row - Stored row
 */
export function toApiKeyPublicRow(row: ApiKeyRow): ApiKeyPublicRow {
  return {
    id: row.id,
    name: row.name,
    plane: row.plane,
    scopes: [...row.scopes],
    tenantId: row.tenantId ?? null,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    rateLimit: row.rateLimit,
    ipAllowlist: [...row.ipAllowlist],
  };
}

/**
 * Whether the client IP matches an allowlist entry.
 * Literals compare exactly. Hostnames resolve at verify time (fail closed).
 *
 * @param entries - IPs and/or hostnames
 * @param ip - Client IP
 * @param lookup - Hostname resolver
 */
export async function allowlistAllowsIp(
  entries: readonly string[],
  ip: string | undefined,
  lookup: AllowlistLookup = lookupAllowlistHost,
): Promise<boolean> {
  if (entries.length === 0) return true;
  if (ip === undefined) return false;
  const client = ip.trim().toLowerCase();
  for (const raw of entries) {
    const entry = normalizeAllowlistEntry(raw);
    if (entry.length === 0) continue;
    if (isIpLiteral(entry)) {
      if (entry === client) return true;
      continue;
    }
    try {
      const addrs = await lookup(entry);
      if (addrs.some((addr) => addr.trim().toLowerCase() === client)) return true;
    } catch {
      // This host fails closed; other entries may still match.
    }
  }
  return false;
}

function normalizeAllowlistEntry(raw: string): string {
  let entry = raw.trim().toLowerCase();
  entry = entry.replace(/^https?:\/\//, "");
  const slash = entry.indexOf("/");
  if (slash >= 0) entry = entry.slice(0, slash);
  if (entry.endsWith(".")) entry = entry.slice(0, -1);
  return entry;
}

function isIpLiteral(entry: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(entry)) {
    return entry.split(".").every((octet) => Number(octet) <= 255);
  }
  return entry.includes(":") && /^[0-9a-f:.]+$/.test(entry);
}

async function lookupAllowlistHost(host: string): Promise<readonly string[]> {
  const rows = await dnsLookup(host, { all: true, verbatim: true });
  return rows.map((row) => row.address);
}

/**
 * Client IP from X-Forwarded-For (right-most trusted hop) or X-Real-IP.
 *
 * @param request - Incoming request
 * @param trustedProxyDepth - Hops from the right (default 1)
 */
export function clientIpFromRequest(request: Request, trustedProxyDepth = 1): string | undefined {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((h) => h.trim())
      .filter((h) => h.length > 0);
    const index = hops.length - trustedProxyDepth;
    if (index >= 0) return hops[index];
  }
  return request.headers.get("x-real-ip")?.trim() || undefined;
}

function takeKeyRate(
  store: ApiKeyStore,
  keyId: string,
  limit: { max: number; per: string },
  nowMs: number,
): boolean {
  const windowMs = parseDurationMs(limit.per);
  const hits = store.rateHits ?? (store.rateHits = new Map<string, number[]>());
  const prev = hits.get(keyId) ?? [];
  const kept = prev.filter((t) => nowMs - t < windowMs);
  if (kept.length >= limit.max) {
    hits.set(keyId, kept);
    return false;
  }
  kept.push(nowMs);
  hits.set(keyId, kept);
  return true;
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
