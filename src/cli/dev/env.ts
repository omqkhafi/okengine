/**
 * Process env of a dev session: restorable overrides, stack hydration, child env.
 *
 * @module
 */

import type { HeroSnapshot } from "./board.ts";
import { encodeHeroSnapshot } from "../hero-meta.ts";

/** Restorable writes to `process.env`. */
export function createProcessEnvOverlay() {
  /** Snapshot keys we mutate so `stop()` can leave the parent shell clean. */
  const processEnvSnapshot = new Map<string, string | undefined>();
  const setProcessEnv = (key: string, value: string): void => {
    if (!processEnvSnapshot.has(key)) processEnvSnapshot.set(key, process.env[key]);
    process.env[key] = value;
  };
  const restoreProcessEnv = (): void => {
    for (const [key, prev] of processEnvSnapshot) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    processEnvSnapshot.clear();
  };
  return { setProcessEnv, restoreProcessEnv };
}

/**
 * Hydrate the parent env with the compose URLs and the session auth secret.
 *
 * @param args - Stack outputs and the env writer
 */
export async function hydrateParentEnv(args: {
  readonly cwd: string;
  readonly stackEnv: Record<string, string> | null;
  readonly stackSqlDriver: string;
  readonly stackKvDriver: string;
  readonly setProcessEnv: (key: string, value: string) => void;
}): Promise<void> {
  const { cwd, stackEnv, stackSqlDriver, stackKvDriver, setProcessEnv } = args;
  // Hydrate parent process.env so schema sync / seed / Console see compose URLs
  // (Backend child gets the same overlay via `env` below). Restored on stop.
  if (stackEnv) {
    for (const [key, value] of Object.entries(stackEnv)) {
      setProcessEnv(key, value);
    }
    setProcessEnv("OKE_DOCKER", "1");
    setProcessEnv("OKE_SQL_DRIVER", stackSqlDriver);
    setProcessEnv("OKE_KV_DRIVER", stackKvDriver);
  }

  // One secret for Console (this process) and the app child. Must land
  // before the first import of the app entry. The context key is already set
  // for a full `oke dev` run; this covers the other callers.
  {
    const { ensureDevAuthSecret, ensureDevContextKey } = await import("../dev-auth-secret.ts");
    setProcessEnv("OKE_AUTH_SECRET", await ensureDevAuthSecret(cwd));
    setProcessEnv("OKE_CONTEXT_KEY", await ensureDevContextKey(cwd));
  }
}

/**
 * Env overlay for the Backend child.
 *
 * @param args - Ports, stack outputs and the hero snapshot
 */
export function buildChildEnv(args: {
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number;
  readonly heroSnapshot: HeroSnapshot;
  readonly stackEnv: Record<string, string> | null;
  readonly stackSqlDriver: string;
  readonly stackKvDriver: string;
}): Record<string, string> {
  const { appPort, consolePort, mcpPort, heroSnapshot, stackEnv, stackSqlDriver, stackKvDriver } =
    args;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    // OKE's own dev/prod target. Bun 1.5 ignores it for Bun.serve; the child
    // gets development mode from `bun --hot` and `development: true`.
    NODE_ENV: "development",
    PORT: String(appPort),
    OKE_DEV_REQUEST_LOG: "1",
    /** Soft-reload hero reprint (Console / MCP URLs + element snapshot). */
    OKE_DEV_HERO_CONSOLE: `http://127.0.0.1:${consolePort}`,
    OKE_DEV_HERO_MCP: `http://127.0.0.1:${mcpPort}`,
    OKE_DEV_HERO_META: encodeHeroSnapshot(heroSnapshot),
    // Propagate opt-out so the app disables ensureFromMeta when auto-push owns DDL.
    ...(stackEnv ?? {}),
    ...(stackEnv
      ? {
          OKE_DOCKER: "1",
          OKE_SQL_DRIVER: stackSqlDriver,
          OKE_KV_DRIVER: stackKvDriver,
        }
      : {}),
    /** Backend child — parent Console owns process-local boot notices. */
    OKE_SUPPRESS_BOOT_WARN: "1",
  };
  return env;
}
