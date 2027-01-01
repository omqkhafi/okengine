/**
 * `oke dev` app child — tiny entry run under `bun --hot`.
 *
 * Does exactly what default {@link import("./dev.ts").DevOptions.startApp}
 * must: import the user app → `boot()` → `createBunRuntime().serve`.
 * Bun soft-reloads this file and the watched app graph while preserving
 * the listen socket (`Bun.serve` id {@link DEV_APP_SERVE_ID}).
 *
 * A reload asks the parent to push a changed schema before it boots. A boot
 * that fails ends this process; the parent starts a new one on the next save.
 *
 * Env:
 * - `OKE_ENTRY` — absolute (or cwd-relative) path to the app module
 * - `PORT` — listen port (`0` = ephemeral)
 * - `OKE_HOSTNAME` — listen hostname (default `127.0.0.1`)
 * - `OKE_READY_PATH` — when set, write bound port here once listening
 * - `OKE_ROOT_DIR` — project root for Manifest extract (defaults to cwd)
 * - `OKE_MANIFEST_PATH` — optional JSON Manifest from the parent `oke dev`
 *   extract (avoids a second extract in the child; Windows-safe fallback)
 *
 * Soft reload must not clear the TTY — the parent `oke dev` board owns
 * Docker status and the first-admin claim code.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { closeSharedPostgresClients } from "../drivers/postgres.ts";
import { installDevHotGeneration, nextDevEvaluation, takeDevHotGeneration } from "./dev-hot.ts";
import { DEV_BEFORE_BOOT, DEV_BOOT } from "./dev/reload-protocol.ts";
import { installGracefulShutdown, type GracefulShutdownApp } from "../kernel/graceful-shutdown.ts";
import type { Manifest } from "../manifest/types.ts";
import { createBunRuntime } from "../runtime/bun.ts";
import { APP_PORT, type FetchApp } from "../runtime/types.ts";
import { formatAppReadyLine } from "../term.ts";

/** Stable Bun.serve id so `--hot` reuses the socket across soft reloads. */
export const DEV_APP_SERVE_ID = "oke-dev-app";

/** App entry shape — FetchApp plus boot before serve. */
type BootableApp = FetchApp & {
  boot(overrides?: { readonly rootDir?: string; readonly manifest?: Manifest }): Promise<unknown>;
  stop(): Promise<void>;
  readonly bootResult?: GracefulShutdownApp["bootResult"];
};

const entry = Bun.env["OKE_ENTRY"];
if (entry === undefined || entry.length === 0) {
  console.error("oke dev-app-runner: OKE_ENTRY is required");
  process.exit(1);
}

const port = Number(Bun.env["PORT"] ?? APP_PORT);
const hostname = Bun.env["OKE_HOSTNAME"] ?? "127.0.0.1";
const readyPath = Bun.env["OKE_READY_PATH"];

// Signal to boot() where to lazily extract effects from when a flow has no
// hand-declared `effects` — kernel/boot.ts's mintCapabilities() reads this
// (explicit opt-in only; the kernel itself never defaults to cwd). `cwd` is
// already the project root here (Bun.spawn's `cwd` option in dev.ts).
process.env["OKE_ROOT_DIR"] ??= process.cwd();

const reload = nextDevEvaluation() > 1;

// The parent's Manifest describes the code of the first load only: a reload
// extracts its own, or a new Flow would boot with no capabilities.
const manifestPath = reload ? undefined : Bun.env["OKE_MANIFEST_PATH"];
let manifest: Manifest | undefined;
if (manifestPath !== undefined && manifestPath.length > 0) {
  try {
    manifest = (await Bun.file(manifestPath).json()) as Manifest;
  } catch (err) {
    console.error(
      `oke dev-app-runner: OKE_MANIFEST_PATH unreadable — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// The old app keeps serving while the parent pushes a changed schema.
if (reload && process.send !== undefined) {
  await new Promise<void>((resume) => {
    process.once("message", (message) => {
      if (message === DEV_BOOT) resume();
    });
    process.send?.(DEV_BEFORE_BOOT);
  });
}

// Soft reload re-enters this file in the same process. Stop the previous
// boot's 1s scheduler and close its Bun.SQL pools before opening new ones.
// Holder `close()` is a no-op on the shared pool, so this has to be explicit.
const previous = takeDevHotGeneration();
/** Hands the requests held during this reload to the app that boots now. */
let release: ((next: BootableApp) => void) | undefined;
if (previous) {
  // The stopped app must not answer: a request would boot it again, against
  // files it was not built from.
  const next = new Promise<BootableApp>((done) => {
    release = done;
  });
  createBunRuntime().serve(
    { name: "oke-dev-reload", fetch: async (request) => (await next).fetch(request) },
    { port, hostname, id: DEV_APP_SERVE_ID, development: true },
  );
  try {
    await previous.dispose();
  } catch (err) {
    console.error(
      `oke dev: previous hot generation failed to dispose — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}
await closeSharedPostgresClients();

/** `bun --hot` survives an uncaught throw: say why and exit, so the parent sees it. */
async function fail(err: unknown): Promise<never> {
  const { formatFatalError } = await import("../term.ts");
  console.error(formatFatalError(err));
  process.exit(1);
}

const absoluteEntry = resolve(entry);
const mod = (await import(pathToFileURL(absoluteEntry).href).catch(fail)) as {
  app?: BootableApp;
};
const app = mod.app;

if (app === undefined || typeof app.boot !== "function" || typeof app.fetch !== "function") {
  console.error(`oke dev: ${absoluteEntry} must export app with boot() and fetch()`);
  process.exit(1);
}

try {
  await app.boot({
    rootDir: process.env["OKE_ROOT_DIR"],
    ...(manifest !== undefined ? { manifest } : {}),
  });
} catch (err) {
  await fail(err);
}
const handle = createBunRuntime().serve(app, {
  port,
  hostname,
  id: DEV_APP_SERVE_ID,
  // Bun 1.5 no longer reads NODE_ENV=development for Bun.serve; say it outright.
  development: true,
});
release?.(app);
const { watchDecisionLockfile } = await import("./decision-lock-watch.ts");
const decisionLockWatch = watchDecisionLockfile(process.env.OKE_ROOT_DIR ?? process.cwd());
const removeSignals = installGracefulShutdown({ app, handle });
installDevHotGeneration({
  async dispose() {
    decisionLockWatch.close();
    removeSignals();
    await app.stop();
    await closeSharedPostgresClients();
  },
});

const appUrl = `http://${formatHostForUrl(hostname)}:${handle.port}`;
// Parent board (claim + Docker) stays. Bun `--no-clear-screen` + no child wipe.
process.stdout.write(formatAppReadyLine(appUrl));

if (readyPath !== undefined && readyPath.length > 0) {
  await Bun.write(readyPath, `${handle.port}\n`);
}

/**
 * Format a hostname for use in a URL (bracket IPv6).
 *
 * @param host - Hostname
 */
function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}
