/**
 * The default app child: spawn `bun --hot`, wait for its port, kill the tree.
 *
 * `bun --hot` reloads a good save on the same socket. A save that does not boot
 * ends the child (a file it did not find yet would not reload it), and the next
 * save starts a new one on the same port. Only the first start may fail the
 * session.
 *
 * @module
 */

import { existsSync, watch, type FSWatcher } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { formatStatusLine } from "../../term.ts";
import { DEV_BEFORE_BOOT, DEV_BOOT } from "./reload-protocol.ts";
import type { DevAppHandle } from "./types.ts";

/** Max wait for the `bun --hot` app child to bind a port. */
const APP_READY_TIMEOUT_MS = 30_000;

/** Quiet time after the last save before a stopped app starts again. */
const RESTART_SETTLE_MS = 200;

/** A file in the project root whose change can fix an app that does not boot. */
const ROOT_FILE = /\.(?:ts|tsx|json)$|^\.env/;

/**
 * SIGKILL a pid and every child (`bun --hot` leaves a worker).
 *
 * @param pid - Root pid
 */
function killProcessTree(pid: number): void {
  const listed = Bun.spawnSync(["pgrep", "-P", String(pid)], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (listed.exitCode === 0) {
    for (const line of listed.stdout.toString().split("\n")) {
      const child = Number(line.trim());
      if (Number.isInteger(child) && child > 0) killProcessTree(child);
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** What the parent session does around a boot of the app child. */
export interface AppHotHooks {
  /** Bring the database up to the code (push a changed schema). Runs before each reload boots. */
  readonly beforeBoot?: () => Promise<void>;
  /** The app is serving again after it had stopped. */
  readonly onRestart?: (url: URL) => void;
  readonly write?: (text: string) => void;
}

/**
 * Count the saves that can change what the app boots.
 *
 * @param cwd - Project root
 * @param entryPath - Absolute app entry
 */
function watchSaves(cwd: string, entryPath: string) {
  let count = 0;
  let waiting: (() => void) | undefined;
  const saved = (filename: string | null): void => {
    const rel = (filename ?? "").replaceAll("\\", "/");
    if (rel.includes("node_modules/")) return;
    count++;
    waiting?.();
  };
  const source = resolve(cwd, "src");
  const watchers: FSWatcher[] = [
    watch(cwd, (_event, filename) => {
      if (ROOT_FILE.test(String(filename ?? ""))) saved(String(filename));
    }),
  ];
  for (const dir of new Set([source, dirname(entryPath), resolve(cwd, "db")])) {
    if (dir === resolve(cwd) || !existsSync(dir)) continue;
    watchers.push(watch(dir, { recursive: true }, (_event, filename) => saved(String(filename))));
  }
  return {
    count: () => count,
    /** Resolves once there has been a save after `mark` and the files are quiet. */
    async after(mark: number): Promise<void> {
      if (count <= mark) {
        await new Promise<void>((done) => {
          waiting = done;
        });
        waiting = undefined;
      }
      let seen: number;
      do {
        seen = count;
        await Bun.sleep(RESTART_SETTLE_MS);
      } while (seen !== count);
    },
    close(): void {
      for (const watcher of watchers) watcher.close();
      waiting?.();
    },
  };
}

/**
 * Default app boot: `bun --hot` on the shipped runner (socket-preserving).
 *
 * @param cwd - Project root
 * @param entryPath - App entry (absolute or cwd-relative)
 * @param appEnv - Env overlay (`PORT`, stack vars, …)
 * @param hooks - Schema push before a boot, and the restart notice
 */
export async function startAppHot(
  cwd: string,
  entryPath: string,
  appEnv: Record<string, string>,
  hooks: AppHotHooks = {},
): Promise<DevAppHandle> {
  const absoluteEntry = resolve(cwd, entryPath);
  const runner = resolve(import.meta.dir, "../dev-app-runner.ts");
  const readyPath = join(tmpdir(), `oke-dev-ready-${crypto.randomUUID()}.txt`);
  const hostname = "127.0.0.1";
  const write = hooks.write ?? ((text: string) => void process.stdout.write(text));
  const env: Record<string, string> = {
    ...appEnv,
    OKE_ENTRY: absoluteEntry,
    OKE_HOSTNAME: hostname,
    OKE_READY_PATH: readyPath,
    OKE_DEV_REQUEST_LOG: "1",
    OKE_DEV_SURFACE: "Backend",
  };
  const saves = watchSaves(cwd, absoluteEntry);
  /** The saves seen when the running child last started on new code. */
  let mark = saves.count();
  let stopped = false;

  // `--no-clear-screen`: Bun must not wipe the parent board (claim + Docker).
  // The runner reprints only the Backend ready line on soft reload.
  const spawn = () => {
    mark = saves.count();
    return Bun.spawn(["bun", "--hot", "--no-clear-screen", runner], {
      cwd,
      env,
      stdout: "inherit",
      stderr: "inherit",
      ipc(message: unknown, child) {
        if (message !== DEV_BEFORE_BOOT) return;
        mark = saves.count();
        void (hooks.beforeBoot?.() ?? Promise.resolve())
          // The push prints its own failure; the boot then says what is missing.
          .catch(() => {})
          .then(() => {
            if (!stopped) child.send(DEV_BOOT);
          });
      },
    });
  };
  let proc = spawn();

  const stop = (): Promise<void> => {
    if (stopped) return proc.exited.then(() => {});
    stopped = true;
    saves.close();
    try {
      // SIGKILL so `bun --hot` cannot linger and hold the project directory
      // open (create-oke afterEach `rmSync` otherwise races the child exit).
      killProcessTree(proc.pid);
    } catch {
      // Inconsequential: process already exited — kill is idempotent best-effort.
    }
    void unlink(readyPath).catch(() => {});
    return proc.exited.then(() => {});
  };

  /** Start a new child after each one that ends, on the next save. */
  const supervise = async (url: URL): Promise<void> => {
    for (;;) {
      await proc.exited;
      if (stopped) return;
      write(formatStatusLine("app stopped — it starts again on your next save"));
      await saves.after(mark);
      if (stopped) return;
      await hooks.beforeBoot?.().catch(() => {});
      if (stopped) return;
      await unlink(readyPath).catch(() => {});
      // The Manifest read at session start is older than the code by now.
      delete env["OKE_MANIFEST_PATH"];
      env["PORT"] = url.port;
      proc = spawn();
      try {
        await waitForAppReady(readyPath, proc, APP_READY_TIMEOUT_MS);
        hooks.onRestart?.(url);
      } catch (err) {
        // A child that exited printed why. One that hangs is ended, to be retried.
        if (!stopped && proc.exitCode === null) {
          write(formatStatusLine(err instanceof Error ? err.message : String(err)));
          killProcessTree(proc.pid);
        }
      }
    }
  };

  try {
    const boundPort = await waitForAppReady(readyPath, proc, APP_READY_TIMEOUT_MS);
    // Child prints the App ready line (again on each soft reload).
    const url = new URL(`http://${hostname}:${boundPort}/`);
    void supervise(url);
    return { stop, port: boundPort, url };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * Poll the ready file until the app child binds a port (or exits).
 *
 * @param readyPath - Path the runner writes
 * @param proc - Child process
 * @param timeoutMs - Max wait
 */
async function waitForAppReady(
  readyPath: string,
  proc: Bun.Subprocess,
  timeoutMs: number,
): Promise<number> {
  const started = Date.now();
  let childExit: number | undefined;
  void proc.exited.then((code) => {
    childExit = code;
  });
  while (Date.now() - started < timeoutMs) {
    const exitCode = proc.exitCode ?? childExit ?? null;
    if (exitCode !== null) {
      throw new Error(`oke dev: app process exited before ready (code ${exitCode})`);
    }
    if (await Bun.file(readyPath).exists()) {
      const text = (await Bun.file(readyPath).text()).trim();
      const port = Number(text);
      if (!Number.isFinite(port) || port <= 0) {
        throw new Error(`oke dev: invalid ready port from app child: ${text}`);
      }
      return port;
    }
    await Bun.sleep(25);
  }
  throw new Error(`oke dev: app did not become ready within ${timeoutMs}ms`);
}
