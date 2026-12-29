/**
 * Lazy signal binder — loaded only when Signal is declared.
 */

import { resolveDriverId, type ConfigEnv } from "../../config/index.ts";
import { SIGNAL_DEFAULTS } from "../../config/driver-defaults.ts";
import { memorySignalDriver } from "../../drivers/signal-memory.ts";
import { createBunSignalRedisClient, redisSignalDriver } from "../../drivers/signal-redis.ts";
import type { SignalRedisClientLike } from "../../drivers/signal-types.ts";
import { createSignalRuntime, type SignalRuntime } from "../../elements/signal.ts";
import { throwOke } from "../errors.ts";
import { resolveInstanceId } from "../instance-id.ts";
import type { BootOptions } from "../boot.ts";
import type { BootHooks } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";
import { engineRef } from "../../drivers/engine-schema.ts";

/**
 * Resolve `drivers.signal` for the active env (default `memory`).
 *
 * @param options - Boot options
 * @param env - Active environment
 */
export function resolveSignalDriverId(options: BootOptions, env: ConfigEnv): string {
  // Defaults cover every ConfigEnv key, so this is never undefined.
  return resolveDriverId(options.config?.drivers?.signal, env, SIGNAL_DEFAULTS)!;
}

function redisUrlFor(docker: boolean): string | undefined {
  const url = process.env.REDIS_URL ?? process.env.OKE_STORE_KV_URL ?? undefined;
  if (!url && docker) {
    throw new Error(
      "oke boot: signal redis driver needs REDIS_URL (did `oke dev -d` write .env.local?)",
    );
  }
  return url;
}

/**
 * Construct a Signal runtime, register decls / binding names, start the bus.
 *
 * Supported ids: `memory` · `redis` · `postgres`. The `postgres` queue is the
 * OKModel one (`oke_signal_messages`), so a `store.sql` schema must carry the
 * engine tables (**OKE1115** otherwise). `nats` fails loud until a
 * native client can be constructed (never silently bind memory).
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param now - Clock
 * @param docker - Docker mode
 * @param source - Store runtime, asked for the engine's OKModel client
 * @param hooks - Boot's close list; with it, the consumers subscribe last
 * @throws OkeError `STORE_ENGINE_TABLES_MISSING` (OKE1115) when `postgres` is
 *   selected and no OKModel store carries the engine tables
 */
export async function bindSignal(
  options: BootOptions,
  env: ConfigEnv,
  now: () => number,
  docker = false,
  source?: EngineModelSource,
  hooks?: BootHooks,
): Promise<SignalRuntime> {
  const signalId = resolveSignalDriverId(options, env);
  const injectedRedis = options.clients?.signalRedis as SignalRedisClientLike | undefined;
  const concurrency = options.signal?.concurrency;
  const shutdownTimeoutMs = options.signal?.shutdownTimeoutMs;

  let signal: SignalRuntime;
  switch (signalId) {
    case "memory":
      signal = createSignalRuntime({
        driver: memorySignalDriver,
        now,
        concurrency,
        shutdownTimeoutMs,
      });
      break;
    case "redis": {
      const redis = injectedRedis ?? createBunSignalRedisClient(redisUrlFor(docker));
      // The bus does not own a client it is handed, so boot closes the one it made.
      if (!injectedRedis) hooks?.opened(() => (redis as { close?(): unknown }).close?.());
      signal = createSignalRuntime({
        driver: redisSignalDriver,
        now,
        redis,
        compete: true,
        consumerId: resolveInstanceId(options.instanceId),
        concurrency,
        shutdownTimeoutMs,
        idempotencyTtlMs: options.signal?.idempotencyTtlMs,
      });
      break;
    }
    case "postgres": {
      const engine = await engineStateOf(source);
      if (!engine) {
        throwOke("STORE_ENGINE_TABLES_MISSING", {
          what: 'drivers.signal "postgres"',
          tables: `${engineRef("oke_signal_messages")}, ${engineRef("oke_signal_writes")}`,
        });
      }
      // The queue is in that store, and the wake-ups ride its client.
      signal = createSignalRuntime({
        driver: engine.signalDriver(),
        now,
        pollMs: 1_000,
        concurrency,
        shutdownTimeoutMs,
      });
      break;
    }
    case "nats":
      throw new Error(
        'oke boot: signal driver "nats" has no production client bind yet — ' +
          'use "redis" or "memory", or inject elements.signal.',
      );
    default:
      throw new Error(
        `oke boot: unknown signal driver "${signalId}" (expected memory · redis · postgres · nats)`,
      );
  }

  for (const decl of options.signals ?? []) {
    signal.register(decl);
  }
  for (const b of options.bindings ?? []) {
    if (b.trigger.kind === "signal") {
      if (!signal.declarations.has(b.trigger.name)) {
        signal.register({
          name: b.trigger.name,
          delivery: "once",
          retries: 3,
          deadLetter: true,
          optional: true,
        });
      }
    }
  }
  const bus = await signal.start();

  const subscribe = async (): Promise<void> => {
    if (options.onSignal) {
      const handler = options.onSignal;
      const seen = new Set<string>();
      for (const b of options.bindings ?? []) {
        if (b.trigger.kind !== "signal") continue;
        const name = b.trigger.name;
        if (seen.has(name)) continue;
        seen.add(name);
        await bus.subscribe(name, `oke:${name}`, async (msg) => {
          await handler(name, msg.payload, {
            ...(msg.parentRunId !== undefined ? { parentRunId: msg.parentRunId } : {}),
            ...(msg.origin !== undefined ? { origin: msg.origin } : {}),
            messageId: msg.id,
          });
        });
      }
    }
  };
  if (hooks) hooks.ready(subscribe);
  else await subscribe();

  return signal;
}
