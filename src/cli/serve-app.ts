/**
 * Boot an app, serve it, and shut it down on a signal. `oke start` and the
 * `oke dev` app child share this; reload handling stays in the dev child.
 */

import { installGracefulShutdown, type GracefulShutdownApp } from "../kernel/graceful-shutdown.ts";
import type { Manifest } from "../manifest/types.ts";
import { createBunRuntime } from "../runtime/bun.ts";
import type { FetchApp, ServeOptions, ServerHandle } from "../runtime/types.ts";

/** App entry shape — FetchApp plus boot before serve. */
export type BootableApp = FetchApp & {
  boot(overrides?: { readonly rootDir?: string; readonly manifest?: Manifest }): Promise<unknown>;
  stop(): Promise<void>;
  readonly bootResult?: GracefulShutdownApp["bootResult"];
};

/**
 * Whether `value` can be booted and served.
 *
 * @param value - Candidate `app` export
 */
export function isBootableApp(value: unknown): value is BootableApp {
  const app = value as Partial<BootableApp> | null | undefined;
  return typeof app?.boot === "function" && typeof app.fetch === "function";
}

/** Options for {@link bootAndServe}. */
export interface BootAndServeOptions {
  /** Project root for the Manifest extract. */
  readonly rootDir?: string;
  readonly manifest?: Manifest;
  readonly serve: ServeOptions;
  /** How long a signal waits for requests in flight before the app stops. */
  readonly drainMs?: number;
}

/**
 * Boot, listen, and install SIGTERM / SIGINT shutdown.
 *
 * @param app - Application
 * @param options - Boot and listen options
 */
export async function bootAndServe(
  app: BootableApp,
  options: BootAndServeOptions,
): Promise<{ readonly handle: ServerHandle; readonly removeSignals: () => void }> {
  await app.boot({
    rootDir: options.rootDir,
    ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
  });
  const handle = createBunRuntime().serve(app, options.serve);
  const removeSignals = installGracefulShutdown({
    app,
    handle,
    ...(options.drainMs !== undefined ? { drainMs: options.drainMs } : {}),
  });
  return { handle, removeSignals };
}
