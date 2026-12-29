/**
 * Lazy gate binder — loaded only when Gate is declared (or required by AI).
 */

import type { ConfigEnv } from "../../config/index.ts";
import { memoryDrivers } from "../../drivers/memory.ts";
import { redisDriver } from "../../drivers/redis.ts";
import type { KvClientLike } from "../../drivers/types.ts";
import { createGateRuntime, type GateKv, type GateRuntime } from "../../elements/gate.ts";
import { flattenGateMembers } from "../../elements/gate/flatten.ts";
import { emitBootWarn } from "../../runtime/boot-warn.ts";
import { throwOke } from "../errors.ts";
import type { BootOptions } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";
import { resolveKvDriverId } from "./kv-driver.ts";
import { engineRef } from "../../drivers/engine-schema.ts";

/** Namespace for gate rate-limit counters (never shares an app kv declaration). */
export const GATE_KV_NAMESPACE = "oke:gates";

let kvMemoryRateWarned = false;

/** Test helper — reset the one-shot in-memory rate-limit warn. */
export function resetGateKvWarnForTests(): void {
  kvMemoryRateWarned = false;
}

/**
 * Warn once: rate limit counters in process memory are not shared, so each
 * instance allows the whole limit.
 */
function warnKvMemoryRates(): void {
  if (kvMemoryRateWarned) return;
  kvMemoryRateWarned = true;
  emitBootWarn(
    'oke boot: drivers.store.kv "memory" — rate limits count per instance, so N instances ' +
      "allow N times each limit. Use drivers.store.kv redis or postgres when you run more than one.",
  );
}

function kvUrlFor(docker: boolean): string {
  const url = process.env.REDIS_URL ?? process.env.OKE_STORE_KV_URL ?? undefined;
  if (!url) {
    throw new Error(
      docker
        ? "oke boot: gate redis kv needs REDIS_URL (did `oke dev` write .env.local?)"
        : "oke boot: gate redis kv needs REDIS_URL — declare drivers.store.kv memory for test, or set REDIS_URL",
    );
  }
  return url;
}

/**
 * Construct a Gate runtime backed by `drivers.store.kv` (namespace {@link GATE_KV_NAMESPACE}).
 *
 * @param options - Boot options
 * @param now - Clock
 * @param env - Active environment
 * @param docker - Docker mode
 * @param source - Store runtime, asked for the engine's OKModel client (`postgres`)
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when `postgres` counts
 *   rate limits and no OKModel store carries the engine tables
 */
export async function bindGate(
  options: BootOptions,
  now: () => number,
  env: ConfigEnv = "test",
  docker = false,
  source?: EngineModelSource,
): Promise<GateRuntime> {
  const kvId = resolveKvDriverId(options, env, docker);
  const injected = options.clients?.kv as KvClientLike | undefined;

  const limits = flattenGateMembers(options.gates ?? []).some((g) => g.kind === "rate");

  let kvNs: GateKv | undefined;
  if (kvId === "postgres") {
    if (limits) {
      const engine = await engineStateOf(source);
      if (!engine) {
        throwOke("STORE_ENGINE_TABLES_MISSING", {
          what: 'drivers.store.kv "postgres"',
          tables: engineRef("oke_kv"),
        });
      }
      const { createModelRateLimiter } = await import("../../engine-state/rate.ts");
      kvNs = await createModelRateLimiter({ db: engine.db, namespace: GATE_KV_NAMESPACE, now });
    }
  } else if (kvId === "redis") {
    // Fail loud when redis is configured without URL/inject — never soft-fallback
    // to memory (that silently doubles rate budgets under horizontal scale).
    const url = injected ? undefined : kvUrlFor(docker);
    kvNs = await redisDriver.open({
      name: GATE_KV_NAMESPACE,
      ...(url !== undefined ? { url } : {}),
      ...(injected !== undefined ? { client: injected } : {}),
      nowMs: now,
    });
  } else {
    if (limits && env !== "test") warnKvMemoryRates();
    kvNs = await memoryDrivers.kv.open({ name: GATE_KV_NAMESPACE, nowMs: now });
  }

  return createGateRuntime({
    gates: options.gates ?? [],
    kv: kvNs,
    now,
  });
}
