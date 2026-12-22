/**
 * Public types of `oke dev`: surface handles, {@link DevOptions}, plan and result.
 *
 * @module
 */

import type { SessionStore } from "../../auth/sessions.ts";
import type { ConsoleAppHandle } from "../../console/server/app.ts";
import type { ConsoleState } from "../../console/server/state.ts";
import type { DeriveOptions } from "../../docker/index.ts";
import type { Manifest } from "../../manifest/types.ts";
import type { McpContext } from "../../mcp/tools.ts";
import type { DevStatus } from "../../term.ts";
import type { ConsoleViteHandle, StartConsoleViteOptions } from "../dev-console-vite.ts";
import type { watchComposeHealth } from "../../docker/compose-health.ts";
import type { runDev } from "./run.ts";

/** Stoppable surface handle. */
export interface DevSurfaceHandle {
  readonly stop: () => void;
}

/** App surface returned by {@link DevOptions.startApp}. */
export interface DevAppHandle {
  readonly stop: () => void | Promise<void>;
  /** Bound listen port (set when serve chooses an ephemeral port). */
  readonly port?: number;
  /** Base URL of the app server. */
  readonly url?: URL;
}

/** Console surface returned by {@link DevOptions.serveConsole}. */
export interface DevConsoleHandle extends DevSurfaceHandle {
  /**
   * Live Console kernel — when present, MCP binds to this state
   * (same Manifest / sessions / runs).
   */
  readonly console?: ConsoleAppHandle;
  /** Bound listen port (may differ from the requested port when `0`). */
  readonly port?: number;
}

/** MCP surface returned by {@link DevOptions.serveMcp}. */
export interface DevMcpHandle extends DevSurfaceHandle {
  /** Bound listen port. */
  readonly port?: number;
  /** Base URL of the MCP server. */
  readonly url?: URL;
}

/** Options for {@link DevOptions.serveMcp}. */
export interface DevServeMcpOptions {
  readonly port: number;
  readonly sessions: SessionStore;
  readonly secret: string;
  readonly context: McpContext;
  readonly now?: () => number;
  readonly hostname?: string;
}

/** Options for {@link DevOptions.serveDocsMcp}. */
export interface DevServeDocsMcpOptions {
  readonly port: number;
  readonly hostname?: string;
}

/** Live `oke dev` session — returned when {@link DevOptions.keepAlive} is false. */
export interface DevSession {
  readonly plan: DevPlan;
  /** Stop app · Console · MCP · watcher · docker compose (when this session started it). */
  readonly stop: () => void;
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number;
  readonly mcpUrl: URL | null;
  /** Docs MCP listen port (read-only, unauthenticated). */
  readonly docsMcpPort: number;
  /** Docs MCP base URL — null when the surface was skipped. */
  readonly docsMcpUrl: URL | null;
  /** Shared with Console — mint `oke-mcp` tokens against this store/secret. */
  readonly secret: string | null;
  readonly sessions: SessionStore | null;
  /** Same Console state MCP reads through (tests seed Manifest / runs here). */
  readonly consoleState: ConsoleState | null;
}

/** Minimal filesystem watcher contract, injectable for deterministic tests. */
export type DevWatchFn = (
  path: string,
  options: { readonly recursive: true },
  listener: (event: "rename" | "change", filename: string | null) => void,
) => { close(): void };

/** Options for {@link runDev}. */
export interface DevOptions {
  readonly cwd?: string;
  readonly entry?: string;
  /**
   * Optional compose role filter. `true` / unset → all roles from images;
   * a string list → only those roles.
   */
  readonly docker?: boolean | readonly string[];
  /**
   * Opt out of auto `oke db push` on schema change for this session.
   * Also set via `--no-db-push`.
   */
  readonly noDbPush?: boolean;
  /** Injectable schema push (tests). Default: `okm push` for an OKModel app, none otherwise. */
  readonly dbPush?: (cwd: string) => Promise<number>;
  /**
   * Called when a schema watch path triggers auto-push (tests).
   *
   * @param filename - Relative path from the watcher
   */
  readonly onDbAutoPush?: (filename: string) => void;
  /**
   * Injectable `.adopt()` barrel regeneration (tests). Default: real
   * `generateAdoptBarrel` + atomic write to `<cwd>/src/flows/index.ts`
   * (`index.ts.tmp` → rename). Runs at session start and again on
   * `src/flows/**` changes except `index.ts` itself. Write-if-changed
   * so the `src/` watcher + bun `--hot` do not loop.
   *
   * @param cwd - Project root
   */
  readonly syncAdoptBarrel?: (cwd: string) => Promise<readonly string[]>;
  /** Watch project source changes (injectable for tests). */
  readonly watchFs?: DevWatchFn;
  readonly images?: Readonly<Record<string, string>>;
  readonly credentials?: DeriveOptions["credentials"];
  readonly write?: (text: string) => void;
  /** Skip spawning the watcher / servers (unit tests). */
  readonly dryRun?: boolean;
  /**
   * When false, return a {@link DevSession} after boot instead of hanging
   * (integration tests). Default true for the CLI.
   */
  readonly keepAlive?: boolean;
  /** Called once all surfaces are listening (before keep-alive). */
  readonly onReady?: (session: DevSession) => void | Promise<void>;
  /** Operator auth secret (shared by Console + MCP). */
  readonly secret?: string;
  /** Seed Manifest into Console (and therefore MCP). */
  readonly manifest?: Manifest | null;
  /** Suppress kernel stdout claim print (default true — the live board owns it). */
  readonly silentClaim?: boolean;
  /** Port overrides (use `0` for ephemeral in tests). */
  readonly appPort?: number;
  readonly consolePort?: number;
  readonly mcpPort?: number;
  readonly docsMcpPort?: number;
  /**
   * Boot compose (injectable).
   *
   * @param composeFiles - `-f` list excluding override if missing
   * @param cwd - Compose directory (`docker/`)
   */
  readonly composeUp?: (composeFiles: readonly string[], cwd: string) => Promise<void>;
  /**
   * Stop compose containers on session exit (injectable). Keeps volumes.
   * Default: `docker compose … stop` with the same `-f` / cwd / env as up.
   *
   * @param composeFiles - `-f` list used at up
   * @param cwd - Compose directory (`docker/`)
   * @param env - Stack env merged into the process env for compose
   */
  readonly composeStop?: (
    composeFiles: readonly string[],
    cwd: string,
    env: Readonly<Record<string, string>>,
  ) => void;
  /**
   * Poll compose service health (injectable). Default: {@link watchComposeHealth}.
   *
   * @param options - Compose files, cwd, env, optional per-service updates
   */
  readonly composeHealth?: (options: {
    readonly files: readonly string[];
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly onUpdate?: (service: string, status: DevStatus) => void;
  }) => Promise<Map<string, DevStatus>>;
  /**
   * Injectable `docker compose ps` runner for live health polls
   * ({@link startComposeHealthWatch} / keyboard refresh). Default: real
   * `docker`. When {@link DevOptions.composeHealth} is set and this is
   * omitted, live polls return empty (unit tests never shell out).
   *
   * @param args - Args after `docker` (e.g. `compose -f … ps -a …`)
   * @param cwd - Compose directory
   * @param env - Stack env merged into the process env
   */
  readonly composeHealthRun?: (
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
  ) => Promise<string>;
  /**
   * Create the three database roles on the local database (injectable). Default:
   * `okm roles apply` through {@link provisionDevRolesIntoStack}.
   *
   * @param input - App root and the stack env (the three role URLs are written back into it)
   */
  readonly provisionRoles?: (input: {
    readonly cwd: string;
    readonly stackEnv: Record<string, string>;
  }) => Promise<import("../okmodel/roles.ts").ProvisionResult>;
  /**
   * Regenerate client types (injectable).
   *
   * @param appUrl - App base URL
   */
  readonly regenClient?: (appUrl: string) => Promise<void>;
  /** Serve Console (injectable). */
  readonly serveConsole?: (port: number) => Promise<DevConsoleHandle>;
  /**
   * Force (`true`) or skip (`false`) Console Vite HMR. Default: attach
   * on an okengine source checkout so `dev:keel` does not need `bun run build`.
   */
  readonly consoleVite?: boolean;
  /**
   * Injectable Console Vite sidecar (tests). Default: {@link startConsoleVite}.
   *
   * @param options - Kernel port + listen preference
   */
  readonly startConsoleVite?: (options: StartConsoleViteOptions) => Promise<ConsoleViteHandle>;
  /**
   * Serve MCP against the live Console context (injectable).
   * Default: {@link serveMcp} on :6535.
   */
  readonly serveMcp?: (options: DevServeMcpOptions) => Promise<DevMcpHandle>;
  /**
   * Serve the read-only docs MCP (injectable).
   * Default: {@link serveDocsMcp} on :6536. Boot failure skips the surface —
   * docs search must never take `oke dev` down.
   */
  readonly serveDocsMcp?: (options: DevServeDocsMcpOptions) => Promise<DevMcpHandle>;
  /**
   * Boot + serve the app entry (injectable).
   * Default: spawn `bun --hot` on the shipped {@link ../dev-app-runner.ts}
   * (import → `app.boot()` → `createBunRuntime().serve`) so Bun soft-reloads
   * app code while preserving the listen socket.
   */
  readonly startApp?: (entry: string, env: Record<string, string>) => Promise<DevAppHandle>;
  /**
   * Override stdin TTY detection (tests). Default: `process.stdin.isTTY`.
   */
  readonly stdinIsTTY?: boolean;
  /**
   * Probe Docker daemon availability (injectable). Default: `docker info`.
   * Skipped on {@link dryRun}; when {@link composeUp} is injected and this is
   * omitted, the probe is a no-op (unit tests never shell out).
   */
  readonly assertDocker?: () => Promise<void>;
}

/** Result of a dry-run / prepared / live-but-detached dev session. */
export interface DevPlan {
  readonly entry: string;
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number;
  readonly docsMcpPort: number;
  readonly stackRoles: readonly string[] | null;
  readonly composeFiles: readonly string[] | null;
  readonly stackEnv: Readonly<Record<string, string>> | null;
}

/** Result of {@link runDev}. */
export interface DevResult {
  readonly code: number;
  readonly plan?: DevPlan;
  /** Present when {@link DevOptions.keepAlive} is false. */
  readonly session?: DevSession;
}
