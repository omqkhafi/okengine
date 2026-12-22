/**
 * `fx.clock`, `fx.cache` and `fx.log` of one run.
 *
 * @module
 */

import type { CreateFxOptions } from "./options.ts";
import type { FxClock, FxCache, FxLog } from "./handles.ts";
import { parseDurationMs } from "../../elements/clock/duration.ts";
import { maskRedactedDeep } from "../redacted.ts";

/**
 * @param options - Options of the run
 * @param now - Clock of the run
 * @param cacheStore - Entries of `fx.cache` for this run
 */
export function createLocalSurfaces(
  options: CreateFxOptions,
  now: () => number,
  cacheStore: Map<string, unknown>,
): readonly [FxClock, FxCache, FxLog] {
  const { journal, onLog, runTelemetry: telemetry } = options;

  const clock: FxClock = {
    now,
    ago(duration: string): number {
      return now() - parseDurationMs(duration);
    },
    fromNow(duration: string): number {
      return now() + parseDurationMs(duration);
    },
    duration(duration: string): number {
      return parseDurationMs(duration);
    },
    async sleep(label: string, duration: string): Promise<void> {
      if (journal) {
        await journal.sleep(label, duration, parseDurationMs);
        return;
      }
      /* non-durable: resolve immediately (tests / sync flows) */
      void label;
      void duration;
    },
  };

  const aiDisablesCache = options.aiRuntime?.autoCacheDisabled === true;

  const cache: FxCache = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      if (aiDisablesCache) return undefined;
      if (cacheStore.has(key)) {
        if (telemetry) telemetry.cacheHits += 1;
        return cacheStore.get(key) as T | undefined;
      }
      if (telemetry) telemetry.cacheMisses += 1;
      return undefined;
    },
    async set(key: string, value: unknown, _ttl?: string): Promise<void> {
      if (aiDisablesCache) return;
      cacheStore.set(key, value);
    },
    async getOrSet<T>(key: string, _ttl: string, produce: () => T | Promise<T>): Promise<T> {
      if (aiDisablesCache) return await produce();
      if (cacheStore.has(key)) {
        if (telemetry) telemetry.cacheHits += 1;
        return cacheStore.get(key) as T;
      }
      if (telemetry) telemetry.cacheMisses += 1;
      const value = await produce();
      cacheStore.set(key, value);
      return value;
    },
  };

  function redactLog(
    message: string,
    data?: Record<string, unknown>,
  ): { message: string; data?: Record<string, unknown> } {
    const vault = options.vaultRuntime;
    // Redacted<T> never yields the real value, but replace instances with a
    // placeholder so payloads stay plain JSON (and never re-wrap on replay).
    const maskedData = data ? maskRedactedDeep(data) : undefined;
    if (!vault) return { message, data: maskedData };
    const safeMessage = vault.redactString(message);
    const safeData = maskedData ? (vault.redact(maskedData) as Record<string, unknown>) : undefined;
    return { message: safeMessage, data: safeData };
  }

  function emitLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data?: Record<string, unknown>,
  ): void {
    const r = redactLog(message, data);
    if (telemetry) {
      telemetry.logs.push({
        level,
        message: r.message,
        ...(r.data !== undefined ? { data: r.data } : {}),
        at: now(),
      });
    }
    onLog?.(level, r.message, r.data);
  }

  const log: FxLog = {
    debug(message, data) {
      emitLog("debug", message, data);
    },
    info(message, data) {
      emitLog("info", message, data);
    },
    warn(message, data) {
      emitLog("warn", message, data);
    },
    error(message, data) {
      emitLog("error", message, data);
    },
  };

  return [clock, cache, log];
}
