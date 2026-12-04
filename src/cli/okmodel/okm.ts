/**
 * Run the app's installed `okm` as a child process with `--json`.
 *
 * `okm` and `oke` stay two tools: this module calls OKModel, it does not wrap
 * or rename it. The script comes from the app's own `okmodel` install, so
 * nothing is downloaded. Every string that leaves this module is scrubbed of
 * database URLs and of the values the child was given: a URL is a secret.
 */
import { resolveOkModel } from "./app.ts";

/** One entry of the envelope's `errors[]` (the fields `oke` reads). */
export interface OkmIssue {
  readonly code: string;
  readonly kind?: string;
  readonly summary: string;
  readonly fix?: string;
  readonly detail?: { readonly text?: string };
}

/** One entry of `warnings[]`. */
export interface OkmWarning {
  readonly code?: string;
  readonly summary: string;
}

/** The `okm.cli/1` document `--json` prints, as far as `oke` reads it. */
export interface OkmEnvelope {
  readonly schema: string;
  readonly command: string | null;
  readonly okmVersion: string;
  readonly ok: boolean;
  readonly exit: number;
  readonly target?: { readonly name: string; readonly protected: boolean };
  readonly data: Record<string, unknown>;
  readonly errors: readonly OkmIssue[];
  readonly warnings: readonly OkmWarning[];
}

/** What one `okm` run gave. */
export interface OkmRun {
  /** The child's exit code. `okm`'s own: 0 done · 1 failed · 2 usage · 3 decision · 4 guard · 5 unreachable. */
  readonly exit: number;
  /** Absent when the child printed no document (crashed, killed, timed out). */
  readonly envelope?: OkmEnvelope;
  /** Why there is no envelope, scrubbed. */
  readonly failure?: string;
  /**
   * Set when the time limit ran out: the child was `"stopped"` (it exited after
   * `kill`), or is `"running"` still (it outlived `SIGKILL` and the grace). What
   * it did to the database before that is not known.
   */
  readonly timedOut?: "stopped" | "running";
}

/** What a finished child gave. */
export interface OkmChildResult {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** A running child: its result, and a way to stop it. */
export interface OkmChild {
  /** Resolves when the process has exited. */
  readonly exited: Promise<OkmChildResult>;
  /** Signal the process (`SIGTERM` by default). A process that already exited ignores it. */
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

/** Starts `[script, ...args]` under Bun. Injected by tests. */
export type OkmSpawn = (
  script: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly env: Record<string, string> },
) => OkmChild;

/** Options for {@link runOkm}. */
export interface RunOkmOptions {
  /** Added to the process env (the `.env.local` overlay). */
  readonly overlay?: Readonly<Record<string, string>>;
  /** Stop a child that runs longer (default 120 s). */
  readonly timeoutMs?: number;
  /** How long a stopped child gets to exit, per signal (default 3 s). */
  readonly graceMs?: number;
  /** Child launcher (default: `Bun.spawn` of the running Bun). */
  readonly spawn?: OkmSpawn;
}

const URL_PATTERN = /\bpostgres(?:ql)?:\/\/[^\s"'`<>]+/gi;

/**
 * Remove database URLs, and any value the child was given, from text.
 *
 * @param text - Output to scrub
 * @param secrets - Values to remove wherever they appear (a URL, its password)
 */
export function scrub(text: string, secrets: readonly string[] = []): string {
  let out = text.replace(URL_PATTERN, "<database url>");
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("<redacted>");
  }
  return out;
}

/**
 * The values to scrub for one run: every overlay value, plus the password and
 * the whole URL of any that parse as a URL.
 *
 * @param values - Overlay values and the process `DATABASE_URL`
 */
export function secretsOf(values: readonly (string | undefined)[]): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (value === undefined || value === "") continue;
    out.add(value);
    try {
      const url = new URL(value);
      if (url.password !== "") {
        out.add(url.password);
        out.add(decodeURIComponent(url.password));
      }
    } catch {
      // Not a URL: the value itself is scrubbed.
    }
  }
  return [...out];
}

/** The real launcher: `Bun.spawn` of the running Bun on the `okm` script. */
export const spawnOkm: OkmSpawn = (script, args, options) => {
  const proc = Bun.spawn([process.execPath, script, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  return {
    exited: Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).then(([stdout, stderr, exit]) => ({ exit, stdout, stderr })),
    kill: (signal = "SIGTERM") => proc.kill(signal),
  };
};

/** Where the next run waits: `okm` runs one at a time, a stopped one included. */
let queue: Promise<unknown> = Promise.resolve();
/** Set while a child that outlived `SIGKILL` has not exited: nothing starts beside it. */
let survivor: Promise<unknown> | undefined;

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_GRACE_MS = 3000;
const CHECK_STATE = "Check the database with `oke db status`.";

const ignore = (): void => {};

/** Resolves `true` when `promise` settles (either way) within `ms`, else `false`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stop a child: `SIGTERM`, then `SIGKILL`, each with `graceMs` to take effect.
 * A child that outlives both is remembered, so nothing starts beside it.
 *
 * @returns Whether the child has exited
 */
async function stop(child: OkmChild, graceMs: number): Promise<boolean> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    child.kill(signal);
    if (await settlesWithin(child.exited, graceMs)) return true;
  }
  const pending = child.exited.then(ignore, ignore);
  survivor = pending;
  void pending.then(() => {
    if (survivor === pending) survivor = undefined;
  });
  return false;
}

/**
 * Run `okm <args> --json` in an app. Runs never overlap: a call waits for the
 * one before it, and after a time limit the child is killed and has exited
 * (or, if it will not, the next call is refused) before anything else starts.
 *
 * @param cwd - App root (where `okmodel.config.ts` is)
 * @param args - `okm` arguments, without `--json`
 * @param options - Env overlay, time limit, test seam
 * @throws OkModelNotInstalledError when the app has no `okmodel`
 */
export async function runOkm(
  cwd: string,
  args: readonly string[],
  options: RunOkmOptions = {},
): Promise<OkmRun> {
  const install = resolveOkModel(cwd);
  const overlay = options.overlay ?? {};
  const env = { ...(process.env as Record<string, string>), ...overlay, NO_COLOR: "1" };
  const secrets = secretsOf([...Object.values(overlay), process.env.DATABASE_URL]);
  const limitMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const spawn = options.spawn ?? spawnOkm;
  const name = `okm ${args.join(" ")}`;

  const job = async (): Promise<OkmRun> => {
    if (survivor !== undefined) {
      return {
        exit: 2,
        failure: `${name} did not start: an earlier okm run could not be stopped and is still running. ${CHECK_STATE}`,
      };
    }
    const child = spawn(install.okm, [...args, "--json"], { cwd, env });
    if (!(await settlesWithin(child.exited, limitMs))) {
      const limit = `${name} did not finish in ${String(limitMs / 1000)} s`;
      return (await stop(child, graceMs))
        ? { exit: 2, timedOut: "stopped", failure: `${limit}; the run was stopped. ${CHECK_STATE}` }
        : {
            exit: 2,
            timedOut: "running",
            failure: `${limit} and could not be stopped; it may still be running. ${CHECK_STATE}`,
          };
    }
    const result = await child.exited;
    const text = result.stdout.trim();
    if (text !== "") {
      try {
        const envelope = JSON.parse(text) as OkmEnvelope;
        return { exit: result.exit, envelope: scrubEnvelope(envelope, secrets) };
      } catch {
        // Not a document: fall through to the failure text.
      }
    }
    const tail = scrub(result.stderr, secrets).trim().split("\n").slice(-3).join(" ");
    return {
      exit: result.exit === 0 ? 2 : result.exit,
      failure: `okm exited ${String(result.exit)} without a result${tail === "" ? "" : `: ${tail}`}`,
    };
  };

  const turn = queue.then(job);
  queue = turn.then(ignore, ignore);
  return turn;
}

/**
 * Scrub every string of an envelope. Only the fields `oke` shows are kept: the
 * rest of `data` goes through as it is (it is JSON the child already made safe),
 * scrubbed as one text.
 *
 * @param envelope - Parsed document
 * @param secrets - Values to remove
 */
function scrubEnvelope(envelope: OkmEnvelope, secrets: readonly string[]): OkmEnvelope {
  return JSON.parse(scrub(JSON.stringify(envelope), secrets)) as OkmEnvelope;
}
