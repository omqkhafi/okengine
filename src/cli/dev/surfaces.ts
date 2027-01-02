/**
 * The listening surfaces of a dev session: Console (and its Vite sidecar),
 * app child, MCP, docs MCP, client regeneration.
 *
 * @module
 */

import { resolve } from "node:path";
import type { SessionStore } from "../../auth/sessions.ts";
import { RUNS_INGEST_PATH } from "../../console/server/runs-ingest.ts";
import type { Manifest } from "../../manifest/types.ts";
import { RUNS_INGEST_SECRET_ENV, RUNS_INGEST_URL_ENV } from "../../runs/bridge-to-console.ts";
import { formatServiceLine, formatStatusLine } from "../../term.ts";
import { clientAdd } from "../client-add.ts";
import {
  shouldAttachConsoleVite,
  startConsoleVite,
  type ConsoleViteHandle,
} from "../dev-console-vite.ts";
import { mcpContextFromConsole } from "../mcp-from-console.ts";
import { describeBootError } from "./app-error.ts";
import { startAppHot } from "./app-process.ts";
import type { DevBoardState } from "./board.ts";
import type { LoadedDevConfig } from "./stack.ts";
import type { DevAppHandle, DevMcpHandle, DevOptions, DevPlan } from "./types.ts";

/**
 * Start the Console Vite HMR sidecar when the session wants one.
 *
 * @param args - Ports and writer
 */
export async function startConsoleViteSidecar(args: {
  readonly options: DevOptions;
  readonly write: (text: string) => void;
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number;
  readonly docsMcpPort: number;
}): Promise<ConsoleViteHandle | null> {
  const { options, write, appPort, consolePort, mcpPort, docsMcpPort } = args;
  let consoleVite: ConsoleViteHandle | null = null;
  // Dry-run already returned above — Vite is a live sidecar, never planned.
  const wantConsoleVite =
    options.consoleVite === true ||
    (options.consoleVite !== false &&
      options.serveConsole === undefined &&
      shouldAttachConsoleVite());
  if (wantConsoleVite) {
    const startVite = options.startConsoleVite ?? startConsoleVite;
    try {
      consoleVite = await startVite({
        consolePort,
        occupied: new Set([appPort, consolePort, mcpPort, docsMcpPort].filter((p) => p !== 0)),
      });
      write(formatStatusLine("Console UI hot reload"));
    } catch (err) {
      write(
        formatStatusLine(
          `Console UI hot reload skipped — ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
  }
  return consoleVite;
}

/**
 * Surface factories: the injected ones, or the real defaults.
 *
 * @param args - Session inputs
 */
export function resolveSurfaceServers(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly loadedConfig: LoadedDevConfig;
  readonly seedManifest: Manifest | null | undefined;
  readonly runsIngestSecret: string;
  readonly consoleVite: ConsoleViteHandle | null;
  /** Push a changed schema before the app child boots new code. */
  readonly beforeBoot: () => Promise<void>;
}) {
  const { options, cwd, write, loadedConfig, seedManifest, runsIngestSecret, consoleVite } = args;
  const { beforeBoot } = args;
  const serveConsole =
    options.serveConsole ??
    (async (port) => {
      const { serveConsole: serveConsoleKernel } = await import("../../console/server/serve.ts");
      const server = await serveConsoleKernel({
        port,
        hostname: "127.0.0.1",
        cwd,
        env: "dev",
        okeConfig: loadedConfig,
        // CLI paints the claim on the live board — do not dump it to raw stdout.
        silentClaim: options.silentClaim ?? true,
        runsIngestSecret,
        ...(options.secret !== undefined ? { secret: options.secret } : {}),
        ...(seedManifest !== undefined && seedManifest !== null ? { manifest: seedManifest } : {}),
        ...(consoleVite ? { spaProxy: { origin: consoleVite.origin } } : {}),
      });
      write(formatServiceLine("Console", `http://127.0.0.1:${server.port}`));
      return {
        console: server.console,
        port: server.port,
        stop() {
          server.stop(true);
        },
      };
    });

  const serveMcpSurface =
    options.serveMcp ??
    (async (mcpOptions) => {
      const { serveMcp } = await import("../../mcp/server.ts");
      const server = await serveMcp({
        port: mcpOptions.port,
        hostname: mcpOptions.hostname ?? "127.0.0.1",
        sessions: mcpOptions.sessions,
        secret: mcpOptions.secret,
        context: mcpOptions.context,
        now: mcpOptions.now,
      });
      write(formatServiceLine("MCP", `http://127.0.0.1:${server.port}`));
      return {
        port: server.port,
        url: server.url,
        stop() {
          server.stop(true);
        },
      };
    });

  const serveDocsMcpSurface =
    options.serveDocsMcp ??
    (async (docsOptions) => {
      const { serveDocsMcp } = await import("../../mcp/docs-server.ts");
      const server = await serveDocsMcp({
        port: docsOptions.port,
        hostname: docsOptions.hostname ?? "127.0.0.1",
      });
      write(formatServiceLine("Docs MCP", `http://127.0.0.1:${server.port}`));
      return {
        port: server.port,
        url: server.url,
        stop() {
          server.stop(true);
        },
      };
    });

  const regen =
    options.regenClient ??
    (async (appUrl) => {
      try {
        await clientAdd({
          url: appUrl,
          out: resolve(cwd, "oke-client.d.ts"),
        });
        write(formatStatusLine("regenerated oke-client.d.ts"));
      } catch (err) {
        // App may not be ready yet on first tick — still surface so a stuck regen is visible.
        write(
          formatStatusLine(
            `oke-client.d.ts regen skipped — ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });

  const startApp: NonNullable<DevOptions["startApp"]> =
    options.startApp ??
    ((entryPath, appEnv) =>
      startAppHot(cwd, entryPath, appEnv, {
        beforeBoot,
        onRestart: (url) => void regen(url.origin),
        write,
      }));

  return { startApp, serveConsole, serveMcpSurface, serveDocsMcpSurface, regen };
}

/**
 * Listen in order: Console, app child, host attach + MCP, docs MCP.
 * Writes the Console URL and state into `state`, and ports into `env`.
 *
 * @param args - Factories, ports, plan and child env
 */
export async function startDevSurfaces(args: {
  readonly servers: ReturnType<typeof resolveSurfaceServers>;
  readonly state: DevBoardState;
  readonly repaintBoard: () => void;
  readonly env: Record<string, string>;
  readonly plan: DevPlan;
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number;
  readonly docsMcpPort: number;
}) {
  const { state, repaintBoard, env, plan, cwd, write } = args;
  const { appPort, consolePort, mcpPort, docsMcpPort } = args;
  const { startApp, serveConsole, serveMcpSurface, serveDocsMcpSurface } = args.servers;

  // Console before host so ingest URL/secret are real when the child boots.
  const consoleServer = await serveConsole(consolePort);
  const boundConsolePort = consoleServer.port ?? consolePort;
  state.consoleState = consoleServer.console?.state ?? null;
  state.claimConsoleUrl = `http://127.0.0.1:${boundConsolePort}`;
  if (state.consoleState && !state.consoleState.setupClosed && process.stdout.isTTY !== true) {
    repaintBoard();
  }
  env.OKE_DEV_HERO_CONSOLE = `http://127.0.0.1:${boundConsolePort}`;
  const ingestSecret = consoleServer.console?.state.runsIngestSecret;
  if (ingestSecret) {
    env[RUNS_INGEST_URL_ENV] = `http://127.0.0.1:${boundConsolePort}${RUNS_INGEST_PATH}`;
    env[RUNS_INGEST_SECRET_ENV] = ingestSecret;
  }

  let app: DevAppHandle | null = await startApp(plan.entry, env);
  let boundAppPort = app.port ?? appPort;
  env.PORT = String(boundAppPort);

  let mcpServer: DevMcpHandle | null = null;
  let secret: string | null = null;
  let sessions: SessionStore | null = null;
  let attachedHost: { readonly stop: () => Promise<void> } | null = null;

  const attachHostOpts = consoleServer.console
    ? {
        entry: plan.entry,
        cwd,
        state: consoleServer.console.state,
        ...(ingestSecret
          ? {
              runsBridge: {
                url: `http://127.0.0.1:${boundConsolePort}${RUNS_INGEST_PATH}`,
                secret: ingestSecret,
              },
            }
          : {}),
      }
    : null;

  if (consoleServer.console && attachHostOpts) {
    const hostState = consoleServer.console.state;
    state.consoleState = hostState;
    try {
      const { attachHostToConsole } = await import("../attach-host-console.ts");
      attachedHost = await attachHostToConsole(attachHostOpts);
    } catch (err) {
      hostState.appError = await describeBootError(cwd, err);
      write(
        formatStatusLine(
          `host attach skipped — ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    }
    secret = hostState.secret;
    sessions = hostState.sessions;
    mcpServer = await serveMcpSurface({
      port: mcpPort,
      sessions: hostState.sessions,
      secret: hostState.secret,
      context: mcpContextFromConsole(hostState),
      now: hostState.now,
      hostname: "127.0.0.1",
    });
  }

  // Docs MCP is independent of Console state — read-only, no sessions/secret.
  // Boot failure (missing docs content, busy port) skips it, never kills dev.
  let docsMcpServer: DevMcpHandle | null = null;
  try {
    docsMcpServer = await serveDocsMcpSurface({ port: docsMcpPort, hostname: "127.0.0.1" });
  } catch (err) {
    write(
      formatStatusLine(`Docs MCP skipped — ${err instanceof Error ? err.message : String(err)}`),
    );
  }

  const boundMcpPort = mcpServer?.port ?? mcpPort;
  const mcpUrl = mcpServer?.url ?? null;
  const boundDocsMcpPort = docsMcpServer?.port ?? docsMcpPort;
  const docsMcpUrl = docsMcpServer?.url ?? null;

  return {
    consoleServer,
    boundConsolePort,
    app,
    boundAppPort,
    mcpServer,
    secret,
    sessions,
    attachedHost,
    docsMcpServer,
    boundMcpPort,
    mcpUrl,
    boundDocsMcpPort,
    docsMcpUrl,
  };
}
