/**
 * Which KV driver `drivers.store.kv` names. Store and Gate both resolve through
 * here, apart from `store.ts` so a policy-only app loads no store drivers.
 */

import { resolveDriverId, type ConfigEnv } from "../../config/index.ts";
import { STORE_KV_DEFAULTS } from "../../config/driver-defaults.ts";
import type { BootOptions } from "../boot.ts"; // type-only — no cycle at runtime

/** KV driver ids boot can bind. */
export type KvDriverId = "memory" | "redis" | "postgres";

/**
 * Resolve the KV driver id. `OKE_KV_DRIVER` overrides the config in docker
 * mode. Any other id stops the boot: falling back to `memory` would count rate
 * limits per process without saying so.
 *
 * @param options - Boot options
 * @param env - Active env
 * @param docker - Docker mode
 */
export function resolveKvDriverId(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
): KvDriverId {
  const fromEnv = process.env.OKE_KV_DRIVER?.trim();
  // Defaults cover every ConfigEnv key, so this is never undefined.
  const id =
    docker && fromEnv
      ? fromEnv
      : resolveDriverId(options.config?.drivers?.store?.kv, env, STORE_KV_DEFAULTS)!;
  if (id === "memory" || id === "redis" || id === "postgres") return id;
  throw new Error(`oke boot: unknown kv driver "${id}" — expected "memory", "redis" or "postgres"`);
}
