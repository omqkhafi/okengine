/**
 * Lazy signal binder — loaded only when Signal is declared.
 */

import { resolveDriverId, type ConfigEnv } from "../../config/index.ts";
import { SIGNAL_DEFAULTS } from "../../config/driver-defaults.ts";
import { affectedRows } from "../../drivers/affected-rows.ts";
import {
  sharedPostgresClient,
  toPostgresParams,
  withPinnedPostgres,
} from "../../drivers/postgres.ts";
import type { PostgresClientLike } from "../../drivers/postgres.ts";
import { memorySignalDriver } from "../../drivers/signal-memory.ts";
import type { PostgresSignalSql } from "../../drivers/signal-postgres.ts";
import {
  POSTGRES_SIGNAL_DEFAULT_LAG_MS,
  openPostgresSignal,
  postgresSignalDriver,
} from "../../drivers/signal-postgres.ts";
import { createBunSignalRedisClient, redisSignalDriver } from "../../drivers/signal-redis.ts";
import type { SignalRedisClientLike } from "../../drivers/signal-types.ts";
import { createSignalRuntime, type SignalRuntime } from "../../elements/signal.ts";
import { resolveInstanceId } from "../instance-id.ts";
import type { BootOptions } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";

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
 * Wrap a Bun.SQL client as the signal driver's query surface.
 * `listen` is omitted — Bun.SQL has no LISTEN/NOTIFY. Boot polls `drain`.
 *
 * @param client - Shared postgres pool
 */
export function asSignalSql(client: PostgresClientLike): PostgresSignalSql {
  return {
    async query(sql, params = []) {
      const result = await client.unsafe(toPostgresParams(sql, params), [...params]);
      if (Array.isArray(result)) return result as Record<string, unknown>[];
      return Array.from(result as ArrayLike<Record<string, unknown>>);
    },
    async exec(sql, params = []) {
      const result = await client.unsafe(toPostgresParams(sql, params), [...params]);
      return { changes: affectedRows(result) };
    },
    begin: (fn) => withPinnedPostgres(client, (tx) => fn(asSignalSql(tx))),
    async close() {
      /* Shared pool — boot owns the connection. */
    },
  };
}

/**
 * Construct a Signal runtime, register decls / binding names, start the bus.
 *
 * Supported ids: `memory` · `redis` · `postgres`. The `postgres` queue is the
 * OKModel one (`oke_signal_messages`) when a `store.sql` schema carries the
 * engine tables, and needs no URL then. `nats` fails loud until a
 * native client can be constructed (never silently bind memory).
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param now - Clock
 * @param docker - Docker mode
 * @param source - Store runtime, asked for the engine's OKModel client
 */
export async function bindSignal(
  options: BootOptions,
  env: ConfigEnv,
  now: () => number,
  docker = false,
  source?: EngineModelSource,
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
      signal = createSignalRuntime({
        driver: redisSignalDriver,
        now,
        redis,
        compete: true,
        consumerId: resolveInstanceId(options.instanceId),
        concurrency,
        shutdownTimeoutMs,
      });
      break;
    }
    case "postgres": {
      const injected = options.clients?.signalSql;
      const engine = injected ? undefined : await engineStateOf(source);
      if (engine) {
        // A `store.sql` schema carries the engine tables: the queue is in
        // that store, and the wake-ups ride its client.
        signal = createSignalRuntime({
          driver: engine.signalDriver(),
          now,
          pollMs: 1_000,
          concurrency,
          shutdownTimeoutMs,
        });
        break;
      }
      const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL ?? undefined;
      if (!injected && !url) {
        throw new Error(
          env === "dev"
            ? 'oke boot: signal driver "postgres" needs DATABASE_URL (did `oke dev` write .env.local?)'
            : 'oke boot: signal driver "postgres" needs DATABASE_URL',
        );
      }
      signal = createSignalRuntime({
        driver: {
          id: postgresSignalDriver.id,
          open: (openOptions) =>
            openPostgresSignal({
              ...openOptions,
              lagMs: injected ? undefined : POSTGRES_SIGNAL_DEFAULT_LAG_MS,
            }),
        },
        now,
        sql: injected ?? asSignalSql(sharedPostgresClient(url)),
        pollMs: injected ? undefined : 1_000,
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

  return signal;
}
