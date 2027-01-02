/**
 * `oke start` — runs exactly what production runs (Docker CMD).
 *
 * An entry that exports a bootable `app` is booted and served here, unless it
 * serves by itself: it handed that app to `createBunRuntime().serve`, or a
 * server of its own listens on `PORT`.
 */

import { resolve } from "node:path";
import { APP_PORT, SERVED } from "../runtime/types.ts";
import { formatAppReadyLine, formatFatalError } from "../term.ts";
import { bootAndServe, isBootableApp } from "./serve-app.ts";

/** Listen on every interface, so a container's published port reaches the app. */
const START_HOSTNAME = "0.0.0.0";

/** Under Docker's 10 s stop timeout, with room left to stop the app. */
const DRAIN_MS = 5_000;

/** Options for {@link runStart}. */
export interface StartOptions {
  readonly cwd?: string;
  readonly entry?: string;
  readonly port?: number;
  readonly write?: (text: string) => void;
  /**
   * Spawn/import hook (tests). Defaults to dynamic-importing the entry.
   *
   * @param entry - Absolute entry path
   * @param env - Process env overlay
   */
  readonly runEntry?: (entry: string, env: Record<string, string>) => Promise<void>;
}

/**
 * Resolve the production entry module.
 *
 * @param cwd - Project root
 * @param explicit - Optional `--entry`
 */
export async function resolveStartEntry(cwd: string, explicit?: string): Promise<string> {
  if (explicit) return resolve(cwd, explicit);
  const pkgPath = resolve(cwd, "package.json");
  if (await Bun.file(pkgPath).exists()) {
    const pkg = (await Bun.file(pkgPath).json()) as {
      main?: string;
      okengine?: { entry?: string };
    };
    if (pkg.okengine?.entry) return resolve(cwd, pkg.okengine.entry);
    if (pkg.main) return resolve(cwd, pkg.main);
  }
  for (const candidate of ["src/app.ts", "src/index.ts", "index.ts", "app.ts"]) {
    const path = resolve(cwd, candidate);
    if (await Bun.file(path).exists()) return path;
  }
  throw new Error("oke start: no entry found — set package.json okengine.entry or pass --entry");
}

/**
 * Run the production entry (Docker CMD).
 *
 * @param options - Entry / port
 */
export async function runStart(options: StartOptions = {}): Promise<number> {
  const write = options.write ?? ((t) => process.stdout.write(t));
  const cwd = options.cwd ?? process.cwd();
  try {
    const entry = await resolveStartEntry(cwd, options.entry);
    const port = String(options.port ?? Number(Bun.env.PORT ?? APP_PORT));
    const env = {
      ...process.env,
      NODE_ENV: "production",
      PORT: port,
      // Signal to boot() where to lazily extract effects from when a flow
      // has no hand-declared `effects` — kernel/boot.ts's mintCapabilities()
      // reads this (explicit opt-in only). docker/prod hard-fail (OKE1020)
      // rather than silently open when neither this nor an explicit
      // `manifest` resolves anything — this just gives that resolution a
      // real chance to succeed instead of failing every time.
      OKE_ROOT_DIR: process.env["OKE_ROOT_DIR"] ?? cwd,
    } as Record<string, string>;
    write(`oke start: ${entry} (port ${port})\n`);
    if (options.runEntry) {
      await options.runEntry(entry, env);
      return 0;
    }
    Object.assign(process.env, env);
    await startEntry(entry, { port: Number(port), write });
    return 0;
  } catch (err) {
    console.error(formatFatalError(err));
    return 1;
  }
}

/**
 * `OKE_ALLOWED_HOSTS`: public host names the app answers to, comma-separated.
 *
 * @param value - Variable value
 */
export function parseAllowedHosts(value: string | undefined): readonly string[] {
  return (value ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter((host) => host.length > 0);
}

/**
 * Import the entry, then boot and serve its `app` unless it serves by itself.
 * Any other server it opens (metrics, say) runs beside the app.
 *
 * @param entry - Absolute entry path
 * @param options - Listen port and output
 */
async function startEntry(
  entry: string,
  options: { readonly port: number; readonly write: (text: string) => void },
): Promise<void> {
  const serve = Bun.serve;
  const ports: (number | undefined)[] = [];
  Bun.serve = ((...args: Parameters<typeof serve>) => {
    const server = serve(...args);
    ports.push(server.port);
    return server;
  }) as typeof serve;
  let app: unknown;
  try {
    app = ((await import(entry)) as { app?: unknown }).app;
  } finally {
    Bun.serve = serve;
  }

  const bootable = isBootableApp(app) ? app : undefined;
  const ownServer =
    (bootable !== undefined && Reflect.get(bootable, SERVED) === true) ||
    ports.includes(options.port);
  if (ownServer || bootable === undefined) {
    exitOnUnhandledSignals();
    if (ports.length > 0) {
      options.write(`oke start: ${entry} serves by itself, so oke start starts no server\n`);
    } else {
      // Nothing left to run: the entry neither served nor kept a worker alive.
      process.once("beforeExit", () => {
        console.error(
          `oke start: ${entry} served nothing — export a bootable \`app\` (export const app = oke(…)) or serve it in the entry`,
        );
        process.exit(1);
      });
    }
    return;
  }

  const { handle } = await bootAndServe(bootable, {
    rootDir: process.env["OKE_ROOT_DIR"],
    serve: {
      port: options.port,
      hostname: process.env["OKE_HOSTNAME"] ?? START_HOSTNAME,
      allowedHosts: parseAllowedHosts(process.env["OKE_ALLOWED_HOSTS"]),
      development: false,
    },
    drainMs: DRAIN_MS,
  });
  const host = handle.hostname.includes(":") ? `[${handle.hostname}]` : handle.hostname;
  options.write(formatAppReadyLine(`http://${host}:${handle.port}`));
}

/**
 * The image runs Bun as PID 1, which ignores a signal nobody listens for.
 * Exit on SIGTERM / SIGINT unless the entry handles it.
 */
function exitOnUnhandledSignals(): void {
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    // First in line, so a handler the entry registered still counts.
    process.prependListener(signal, () => {
      if (process.listenerCount(signal) === 1) process.exit(code);
    });
  }
}

/**
 * CLI entry for `oke start`.
 *
 * @param args - Args after `start`
 */
export async function startCli(args: readonly string[]): Promise<number> {
  let entry: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--entry" || a === "-e") entry = args[++i];
    else if (a === "--port" || a === "-p") port = Number(args[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(`oke start [--entry|-e src/app.ts] [--port|-p 6530]

Run exactly what production runs. This is the Docker CMD.
Serves the entry's exported app, unless the entry serves by itself
(createBunRuntime().serve with that app, or a server on PORT).

  PORT               listen port (default ${APP_PORT})
  OKE_HOSTNAME       listen address (default ${START_HOSTNAME})
  OKE_ALLOWED_HOSTS  public host names, comma-separated (loopback is always allowed)
`);
      return 0;
    }
  }
  return runStart({ entry, port });
}
