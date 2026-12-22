/**
 * Shapes of `fx.clock`, `fx.cache`, `fx.log` and the stub store handle.
 *
 * @module
 */

import type { ResourceRef } from "../../manifest/types.ts";
import type { StoreHandle } from "../../elements/store.ts";

/** Clock surface on `fx`. */
export interface FxClock {
  /**
   * Current epoch-ms (injectable via {@link CreateFxOptions.now}).
   * Pass into SQL `timestamp` / `date` columns as-is — store insert/update
   * and WHERE binds coerce finite numbers and parseable ISO strings to `Date`.
   */
  now(): number;
  /**
   * Instant `duration` before {@link FxClock.now} (`"30d"` → now − 30 days).
   * Uses the same duration strings as {@link FxClock.sleep} / `every()`.
   *
   * @param duration - Duration string (e.g. `"30d"`, `"2h"`)
   */
  ago(duration: string): number;
  /**
   * Instant `duration` after {@link FxClock.now} (`"14d"` → now + 14 days).
   * Uses the same duration strings as {@link FxClock.sleep} / `every()`.
   *
   * @param duration - Duration string (e.g. `"14d"`, `"15m"`)
   */
  fromNow(duration: string): number;
  /**
   * Span in milliseconds (`"30d"` → `2_592_000_000`). Compose with a stored
   * instant: `createdAt + fx.clock.duration("7d")`. Unknown strings are `0`.
   *
   * @param duration - Duration string (e.g. `"30d"`, `"200ms"`)
   */
  duration(duration: string): number;
  /**
   * Durable sleep — when the flow is `durable`, journals the wake time and
   * survives restart / deploy. Without a journal, resolves immediately
   * (non-durable flows).
   *
   * @param label - Step label for the journal
   * @param duration - Duration string (e.g. `"7d"`, `"2m"`)
   */
  sleep(label: string, duration: string): Promise<void>;
}

/** In-memory cache surface. */
export interface FxCache {
  /**
   * Get a cached value.
   *
   * @param key - Cache key
   */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /**
   * Set a cached value.
   *
   * @param key - Cache key
   * @param value - Value to store
   * @param ttl - Optional TTL string (ignored by the stub)
   */
  set(key: string, value: unknown, ttl?: string): Promise<void>;
  /**
   * Get-or-set helper.
   *
   * @param key - Cache key
   * @param ttl - TTL string (ignored by the stub)
   * @param produce - Producer when missing
   */
  getOrSet<T>(key: string, ttl: string, produce: () => T | Promise<T>): Promise<T>;
}

/** Structured logger surface. */
export interface FxLog {
  /** Debug line. */
  debug(message: string, data?: Record<string, unknown>): void;
  /** Info line. */
  info(message: string, data?: Record<string, unknown>): void;
  /** Warning line. */
  warn(message: string, data?: Record<string, unknown>): void;
  /** Error line. */
  error(message: string, data?: Record<string, unknown>): void;
}

/**
 * In-memory / stub store handle when no {@link StoreRuntime} is bound.
 * Read ops record `read`; write ops record `write`.
 */
export interface FxStubStoreHandle {
  /** Resource ref this handle is bound to. */
  readonly ref: ResourceRef;
  /**
   * Read a value by key (records a `read` effect).
   *
   * @param key - Row / entry key
   */
  get(key: string): Promise<unknown>;
  /**
   * Write a value by key (records a `write` effect).
   *
   * @param key - Row / entry key
   * @param value - Value to store
   */
  set(key: string, value: unknown): Promise<void>;
  /**
   * Stub select — records a `read` and returns all rows.
   */
  select(): Promise<unknown[]>;
  /**
   * Stub insert — records a `write`.
   *
   * @param row - Row to insert
   */
  insert(row: Record<string, unknown>): Promise<{ id: string }>;
  /**
   * Stub delete — records a `write`.
   *
   * @param key - Row key
   */
  delete(key: string): Promise<boolean>;
  /**
   * Audit-plugin convenience (no-op on the stub).
   *
   * @param _ctx - Unused context
   */
  log(_ctx?: unknown): Promise<void>;
  /** Audit-plugin CLI convenience. */
  exportCsv(): Promise<string>;
}

/**
 * Handle returned by {@link Fx.store} — driver-backed SQL/KV/files/index
 * when a runtime is bound, otherwise the in-memory stub.
 */
export type FxStoreHandle = StoreHandle | FxStubStoreHandle;
