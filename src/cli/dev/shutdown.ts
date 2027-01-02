/**
 * Teardown of a dev session, and the signals that run it.
 *
 * @module
 */

import { unlink } from "node:fs/promises";
import type { createAnchoredBoard } from "../../term.ts";
import type { ConsoleViteHandle } from "../dev-console-vite.ts";
import { clearDevSessionLock } from "../dev-session-lock.ts";
import type { StartedStack } from "./stack.ts";
import type { DevAppHandle, DevConsoleHandle, DevMcpHandle, DevOptions } from "./types.ts";
import type { createSchemaAutoPush, startDevWatchers } from "./watchers.ts";

/** Everything a session holds open. */
export type DevShutdownHandles = Awaited<ReturnType<typeof startDevWatchers>> & {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly restoreWarn: () => void;
  readonly restoreProcessEnv: () => void;
  readonly bootBoard: ReturnType<typeof createAnchoredBoard>;
  readonly autoPushRunner: Awaited<ReturnType<typeof createSchemaAutoPush>>["runner"];
  readonly consoleServer: DevConsoleHandle;
  readonly mcpServer: DevMcpHandle | null;
  readonly docsMcpServer: DevMcpHandle | null;
  stopAiModelWatch: (() => void) | null;
  stopComposeHealthWatch: (() => void) | null;
  attachedHost: { readonly stop: () => Promise<void> } | null;
  app: DevAppHandle | null;
  consoleVite: ConsoleViteHandle | null;
  seedManifestPath: string | undefined;
  dockerStarted: StartedStack | null;
};

/**
 * Register SIGINT / SIGTERM / SIGHUP and return the session `stop`.
 *
 * @param handles - Open resources; `stop` clears them
 */
export function installDevShutdown(handles: DevShutdownHandles): () => void {
  const { options, cwd, restoreWarn, restoreProcessEnv, bootBoard, autoPushRunner } = handles;
  const { clientRegen, manifestRefresh, watcher, schemaWatcher, decisionLockWatch } = handles;
  const { consoleServer, mcpServer, docsMcpServer } = handles;

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    restoreWarn();
    handles.stopAiModelWatch?.();
    handles.stopAiModelWatch = null;
    handles.stopComposeHealthWatch?.();
    handles.stopComposeHealthWatch = null;
    bootBoard.stop();
    autoPushRunner.cancel();
    clientRegen.cancel();
    manifestRefresh.cancel();
    watcher.close();
    schemaWatcher?.close();
    decisionLockWatch.close();
    const host = handles.attachedHost;
    handles.attachedHost = null;
    void host?.stop();
    const appHandle = handles.app;
    handles.app = null;
    void Promise.resolve(appHandle?.stop());
    void import("../../drivers/postgres.ts")
      .then(async ({ pauseSharedPostgresClients, resumeSharedPostgresClients }) => {
        await pauseSharedPostgresClients();
        resumeSharedPostgresClients();
      })
      .catch(() => {});
    consoleServer.stop();
    mcpServer?.stop();
    docsMcpServer?.stop();
    const vite = handles.consoleVite;
    handles.consoleVite = null;
    void vite?.stop();
    void clearDevSessionLock(cwd);
    if (handles.seedManifestPath) {
      void unlink(handles.seedManifestPath).catch(() => {});
      handles.seedManifestPath = undefined;
    }
    if (handles.dockerStarted) {
      const started = handles.dockerStarted;
      handles.dockerStarted = null;
      const stopCompose =
        options.composeStop ??
        ((files, dir, env) => {
          const args = ["compose", ...files.flatMap((f) => ["-f", f]), "stop"];
          const result = Bun.spawnSync(["docker", ...args], {
            cwd: dir,
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, ...env },
          });
          if (result.exitCode !== 0) {
            console.error(
              `oke dev: docker compose stop exited ${result.exitCode ?? "unknown"} (containers may still be running)`,
            );
          }
        });
      try {
        stopCompose(started.files, started.cwd, started.env);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
      }
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
    restoreProcessEnv();
  };

  const onSignal = () => {
    stop();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  // Terminal close often delivers SIGHUP rather than SIGINT.
  process.on("SIGHUP", onSignal);

  return stop;
}
