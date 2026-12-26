/**
 * Lazy instance-registry binder — loaded only when the fleet is active.
 */

import type { ConfigEnv } from "../../config/index.ts";
import { createPostgresInstanceStore } from "../../drivers/instances-postgres.ts";
import { createInstanceRuntime, type InstanceRuntime, type InstanceStore } from "../instances.ts";
import type { BootOptions } from "../boot.ts";
import type { BootHooks } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";

/** Result of binding the fleet registry. */
export interface BindInstancesResult {
  readonly instances: InstanceRuntime;
}

/**
 * Shared SQL URL used by Clock / Journal / the fleet registry.
 *
 * @returns DATABASE_URL or OKE_STORE_SQL_URL
 */
export function sharedSqlUrl(): string | undefined {
  return process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL ?? undefined;
}

/**
 * Construct a heartbeat runtime. Supported stores: injected · the engine's
 * OKModel store (`oke_instances` carried by a `store.sql` schema) · postgres.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param instanceId - Unified process id
 * @param now - Clock
 * @param source - Store runtime, asked for the engine's OKModel client
 * @param hooks - Boot's close list
 */
export async function bindInstances(
  options: BootOptions,
  env: ConfigEnv,
  instanceId: string,
  now: () => number,
  source?: EngineModelSource,
  hooks?: BootHooks,
): Promise<BindInstancesResult | undefined> {
  const prebuilt = options.elements?.instances;
  if (prebuilt) return { instances: prebuilt };

  let store: InstanceStore | undefined = options.instanceStore;
  if (!store) {
    if (env === "test") return undefined;
    const engine = await engineStateOf(source);
    if (engine) {
      store = engine.instances();
    } else {
      const url = sharedSqlUrl();
      if (!url) return undefined;
      store = await createPostgresInstanceStore({ url });
    }
  }

  const instances = createInstanceRuntime({
    instanceId,
    store,
    env,
    now,
    heartbeatMs: options.instanceHeartbeatMs,
    leaseMs: options.instanceLeaseMs,
  });
  hooks?.opened(async (failed) => {
    try {
      // A failed start leaves no row in the census; a stop released it already.
      if (failed) await instances.release();
    } finally {
      // An injected store is the caller's on a failed start.
      if (!failed || !options.instanceStore) await instances.close();
    }
  });
  await instances.heartbeat();
  return { instances };
}
