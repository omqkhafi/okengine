/**
 * Shared lookups for the links unit.
 *
 * `_` prefix is skipped by `oke build` — this is not a route.
 * Pure helpers and the redirect cache; the flows own the store calls.
 */

import type { Fx } from "okengine";

import { db, redirects } from "@/core";
import { RESERVED_CODES } from "./shapes";

/** Cached redirect payload in `store.kv("redirects")`. */
export type RedirectCache = {
  readonly url: string;
  readonly expiresAt: string | null;
};

/**
 * Whether `raw` is a reserved path segment (`health`, `links`, `auth`).
 *
 * @param raw - Candidate short code
 */
export function isReservedCode(raw: string): boolean {
  return (RESERVED_CODES as readonly string[]).includes(raw.toLowerCase());
}

/**
 * Public short URL from `PUBLIC_API_URL` cleartext and a short code.
 *
 * @param origin - Revealed `PUBLIC_API_URL` (trailing slash ignored)
 * @param code - Short code
 */
export function publicShortUrl(origin: string, code: string): string {
  return `${origin.replace(/\/$/, "")}/${code}`;
}

/** Map a store temporal (`Date` / ISO / epoch-ms) to an ISO wire string. */
export function toIsoInstant(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return new Date(value).toISOString();
  return new Date(Number(value)).toISOString();
}

/**
 * UTC calendar day (`YYYY-MM-DD`) for `fx.clock.now()`.
 *
 * @param now - Epoch ms from `fx.clock.now()`
 */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Whether the destination is past `expiresAt` at `now`.
 *
 * @param expiresAt - Stored expiry (ISO / Date / epoch-ms) or `null`
 * @param now - Epoch ms from `fx.clock.now()`
 */
export function isExpired(expiresAt: unknown, now: number): boolean {
  if (expiresAt == null) return false;
  return new Date(toIsoInstant(expiresAt)).getTime() <= now;
}

/** Narrow a KV payload to {@link RedirectCache}. */
export function asRedirectCache(value: unknown): RedirectCache | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { readonly url?: unknown; readonly expiresAt?: unknown };
  if (typeof row.url !== "string") return null;
  return {
    url: row.url,
    expiresAt: typeof row.expiresAt === "string" ? row.expiresAt : null,
  };
}

/**
 * Public 302 — raw `Response` is the envelope exception for `Location`.
 *
 * @param url - Destination the redirector will follow
 */
export function redirectTo(url: string): Response {
  return new Response(null, { status: 302, headers: { Location: url } });
}

/**
 * Warm `store.kv("redirects")` so `GET /:code` can 302 without SQL.
 *
 * @param fx - Flow effects
 * @param code - Short code
 * @param url - Destination
 * @param expiresAt - Stored expiry (`Date` / ISO / epoch-ms) or `null`
 */
export async function warmRedirectCache(
  fx: Fx,
  code: string,
  url: string,
  expiresAt: unknown,
): Promise<void> {
  await fx.store(redirects).set(
    code,
    { url, expiresAt: expiresAt == null ? null : toIsoInstant(expiresAt) },
    "24h",
  );
}

/**
 * SQL fallback when KV is cold — live row, then warm the cache.
 *
 * Archived or past `expiresAt` is `null` (the caller answers `NotFound`).
 *
 * @param fx - Flow effects
 * @param code - Path `:code`
 */
export async function loadLiveUrl(fx: Fx, code: string): Promise<string | null> {
  const { links } = fx.store(db);
  const row = await links.one({ where: { code, archivedAt: null } });
  if (!row || isExpired(row.expiresAt, fx.clock.now())) return null;
  await warmRedirectCache(fx, code, row.url, row.expiresAt);
  return row.url;
}

/** Default page size when the request names none. */
const DEFAULT_PAGE_SIZE = 25;

/**
 * The page size for a list request.
 *
 * @param input - Parsed `filters(spec)` request
 */
export function pageSize(input: { readonly limit?: number | undefined }): number {
  return input.limit ?? DEFAULT_PAGE_SIZE;
}

/**
 * One keyset page as `{ data, meta }` for `fx.json.with`.
 *
 * @param page - What `table.page(...)` resolved
 * @param limit - The page size the call used
 */
export function listResponse<Row>(
  page: { readonly items: readonly Row[]; readonly next?: string | null | undefined },
  limit: number,
) {
  const next = page.next ?? null;
  return {
    data: [...page.items],
    meta: {
      mode: "cursor" as const,
      limit,
      next: next === null ? null : { cursor: next },
      prev: null,
    },
  };
}
