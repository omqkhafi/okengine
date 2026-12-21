/**
 * Live scopes — the scopes a principal holds *now*, not at sign-in.
 *
 * Three pieces, each small:
 *
 * - a **change signal** ({@link emitAuthChange}): one call from every place a
 *   role, grant, key, or membership changes;
 * - a **cache** ({@link createScopeCache}) of at most {@link SCOPE_CACHE_TTL_MS}
 *   per session / key, dropped by that signal;
 * - the **resolver** ({@link createLiveScopes}) that reads the source (the
 *   app's `gate.auth.scopes`) through the cache.
 *
 * The signal is in-process. Another instance sees the change when its entry
 * expires, so the TTL is the longest a stale scope can live.
 */

import { canGrant } from "./scopes.ts";

/** Longest a resolved scope set is kept, per session or key. */
export const SCOPE_CACHE_TTL_MS = 60_000;

/** What changed. */
export type AuthChange =
  | { readonly kind: "role"; readonly roleId?: string }
  | { readonly kind: "grant"; readonly roleId?: string; readonly userId?: string }
  | { readonly kind: "key"; readonly keyId?: string }
  /** A session family was revoked (sign-out, reuse detection). Scopes are unaffected. */
  | { readonly kind: "session"; readonly familyId: string }
  | {
      readonly kind: "membership";
      readonly tenantId: string;
      readonly userId?: string;
      /** The member (or, without `userId`, the whole tenant) is gone: its sessions end. */
      readonly removed?: boolean;
    };

/** A listener for {@link emitAuthChange}. */
export type AuthChangeListener = (change: AuthChange) => void;

const listeners = new Set<AuthChangeListener>();

/**
 * Say that a role, grant, key, or membership changed. Every live-scope cache
 * in the process drops what it holds, and the next request resolves again.
 *
 * @param change - What changed
 */
export function emitAuthChange(change: AuthChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch {
      // A listener must not block the write that caused the change.
    }
  }
}

/**
 * Listen for auth changes.
 *
 * @param listener - Called on every change
 * @returns Stop listening
 */
export function onAuthChange(listener: AuthChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Per-key cache with a hard TTL and an injectable clock. */
export interface ScopeCache {
  /**
   * The cached value, or the loaded one. Loads are shared while in flight.
   *
   * @param key - Session or key id
   * @param load - Read from the source
   */
  get(key: string, load: () => Promise<readonly string[]>): Promise<readonly string[]>;
  /** Drop everything. */
  clear(): void;
  /** Stop listening for changes. */
  dispose(): void;
}

/** Options for {@link createScopeCache}. */
export interface ScopeCacheOptions {
  readonly now?: () => number;
  /** Capped at {@link SCOPE_CACHE_TTL_MS}. */
  readonly ttlMs?: number;
}

/**
 * Create a scope cache that the change signal clears.
 *
 * @param options - Clock and TTL
 */
export function createScopeCache(options: ScopeCacheOptions = {}): ScopeCache {
  const now = options.now ?? (() => Date.now());
  const ttl = Math.min(options.ttlMs ?? SCOPE_CACHE_TTL_MS, SCOPE_CACHE_TTL_MS);
  const entries = new Map<
    string,
    { readonly at: number; readonly scopes: Promise<readonly string[]> }
  >();
  // A change that lands while a load is in flight must not be cached over.
  let epoch = 0;
  const stop = onAuthChange((change) => {
    if (change.kind === "session") return;
    epoch++;
    entries.clear();
  });
  return {
    get(key, load) {
      const t = now();
      const hit = entries.get(key);
      if (hit !== undefined && t - hit.at < ttl) return hit.scopes;
      const startedAt = epoch;
      const scopes = load();
      entries.set(key, { at: t, scopes });
      // A failed load is not kept: the next request asks the source again.
      scopes.catch(() => {
        if (entries.get(key)?.scopes === scopes) entries.delete(key);
      });
      void scopes.then(
        () => {
          if (epoch !== startedAt && entries.get(key)?.scopes === scopes) entries.delete(key);
        },
        () => undefined,
      );
      return scopes;
    },
    clear() {
      entries.clear();
    },
    dispose() {
      stop();
      entries.clear();
    },
  };
}

/** What `gate.auth.scopes` answers: the scopes this user holds now. */
export type UserScopeSource = (who: {
  readonly userId: string;
  /** Tenant of the request, or `null`. */
  readonly tenantId: string | null;
}) => Iterable<string> | Promise<Iterable<string>>;

/** The resolver a request asks. */
export interface LiveScopes {
  /**
   * Scopes the user holds now, through the cache.
   *
   * @param userId - Session subject
   * @param tenantId - Request tenant
   * @param cacheKey - Session id (or token id); one entry each
   */
  ofUser(userId: string, tenantId: string | null, cacheKey: string): Promise<readonly string[]>;
  /**
   * Scopes the user holds now, straight from the source (sign-in and refresh).
   *
   * @param userId - Subject
   * @param tenantId - Tenant of the session
   */
  read(userId: string, tenantId: string | null): Promise<readonly string[]>;
  /** Stop listening for changes. */
  dispose(): void;
}

/**
 * Bind a source to a cache.
 *
 * @param source - `gate.auth.scopes`
 * @param options - Clock and TTL for the cache
 */
export function createLiveScopes(
  source: UserScopeSource,
  options: ScopeCacheOptions = {},
): LiveScopes {
  const cache = createScopeCache(options);
  return {
    ofUser: (userId, tenantId, cacheKey) =>
      cache.get(`${cacheKey}\u0000${tenantId ?? ""}`, async () => [
        ...(await source({ userId, tenantId })),
      ]),
    read: async (userId, tenantId) => [...(await source({ userId, tenantId }))],
    dispose: () => cache.dispose(),
  };
}

/**
 * Narrow a granted set to what the source still lets the user hold.
 * Same rule as delegation ({@link canGrant}), so `notes:*` still covers `notes:read`.
 * Never widens: a scope not in `granted` is never added.
 *
 * @param granted - Scopes on the token, session, or consent
 * @param live - Scopes the user holds now
 */
export function narrowTo(granted: Iterable<string>, live: readonly string[]): string[] {
  return [...granted].filter((scope) => canGrant(live, [scope]));
}
