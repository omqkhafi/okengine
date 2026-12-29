/**
 * The CLI step: run the app's OKModel schema module in a child process and
 * write `.oke/schema-facts.json`.
 *
 * - A module that throws mid-edit keeps the last good file; the failure names
 *   the file.
 * - Runs are numbered per app root. A run that finishes after a newer one
 *   started never writes, and starting a newer run stops the older child, so a
 *   slow first run cannot overwrite the facts of a faster second edit.
 * - The file is written whole (temp file, rename) and only when its content
 *   changed, so a reader never sees half a file and dev watchers see no churn.
 */
import { mkdir, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import type { ChildResult, FactsFailureCode } from "./child.ts";
import { readSchemaFacts, SchemaFactsError, schemaFactsPath } from "./read.ts";
import type { SchemaFacts } from "./types.ts";

/** Result of one {@link refreshSchemaFacts}. */
export type RefreshFactsResult =
  | {
      readonly ok: true;
      readonly facts: SchemaFacts;
      readonly path: string;
      /** `false` when the file already held these facts, or a newer run owns it. */
      readonly written: boolean;
      /** A newer run started first; these facts were not written. */
      readonly superseded: boolean;
    }
  | {
      readonly ok: false;
      readonly code: FactsFailureCode | "timeout" | "crashed" | "superseded" | "version";
      readonly message: string;
      /** File the failure belongs to, relative to the app root. */
      readonly file?: string;
      /** An earlier facts file stays in place. */
      readonly keptLastGood: boolean;
    };

/** Spawns the child: `[bun, child.ts, rootDir, resultFile]`. Injected by tests. */
export type FactsSpawn = (
  args: readonly string[],
  cwd: string,
) => { readonly exited: Promise<number>; kill(): void; readonly stderr: Promise<string> };

/** Options for {@link refreshSchemaFacts}. */
export interface RefreshFactsOptions {
  /** Child launcher (default: `Bun.spawn` of the running Bun). */
  readonly spawn?: FactsSpawn;
  /** Child script (default: `./child.ts` beside this file). Tests point it at a stub. */
  readonly childScript?: string;
  /** Stop a child that runs longer (default 60 s). */
  readonly timeoutMs?: number;
}

interface Latest {
  seq: number;
  kill?: () => void;
}
const latestByRoot = new Map<string, Latest>();

const defaultSpawn: FactsSpawn = (args, cwd) => {
  const proc = Bun.spawn([process.execPath, ...args], {
    cwd,
    // As this process has it now: without `env`, Bun passes the environment it started with.
    env: process.env,
    stdout: "ignore",
    stderr: "pipe",
    stdin: "ignore",
  });
  return {
    exited: proc.exited,
    kill: () => proc.kill(),
    stderr: new Response(proc.stderr).text(),
  };
};

/** Same facts apart from the run time. */
function sameFacts(a: SchemaFacts, b: SchemaFacts): boolean {
  return JSON.stringify({ ...a, generatedAt: "" }) === JSON.stringify({ ...b, generatedAt: "" });
}

/** The facts file on disk: its facts, or the message of a version that is not ours. */
async function onDisk(root: string): Promise<{ facts?: SchemaFacts; foreign?: string }> {
  try {
    const facts = await readSchemaFacts(root);
    return facts === undefined ? {} : { facts };
  } catch (error) {
    // A damaged file is replaced by the next good run; another version's is not.
    return error instanceof SchemaFactsError && error.reason === "version"
      ? { foreign: error.message }
      : {};
  }
}

/**
 * Run the schema module and write the facts file.
 *
 * @param rootDir - App root (holds `okmodel.config.ts`)
 * @param options - Test seams and the time limit
 */
export async function refreshSchemaFacts(
  rootDir: string,
  options: RefreshFactsOptions = {},
): Promise<RefreshFactsResult> {
  const root = resolve(rootDir);
  const path = schemaFactsPath(root);
  const start = await onDisk(root);
  if (start.foreign !== undefined) {
    return { ok: false, code: "version", message: start.foreign, keptLastGood: true };
  }
  const older = latestByRoot.get(root);
  const mine: Latest = { seq: (older?.seq ?? 0) + 1 };
  older?.kill?.();
  latestByRoot.set(root, mine);
  const superseded = (): boolean => latestByRoot.get(root) !== mine;

  const resultFile = resolve(tmpdir(), `oke-facts-${crypto.randomUUID()}.json`);
  const script = options.childScript ?? resolve(import.meta.dir, "child.ts");
  const child = (options.spawn ?? defaultSpawn)([script, root, resultFile], root);
  mine.kill = () => child.kill();
  const limitMs = options.timeoutMs ?? 60_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, limitMs);

  try {
    const code = await child.exited;
    const existing = (await onDisk(root)).facts;
    const lastGood = existing !== undefined;
    if (superseded()) {
      return {
        ok: false,
        code: "superseded",
        message: "a newer run started",
        keptLastGood: lastGood,
      };
    }
    if (timedOut) {
      return {
        ok: false,
        code: "timeout",
        message: `the schema module did not finish in ${String(limitMs / 1000)} s`,
        keptLastGood: lastGood,
      };
    }
    const resultText = (await Bun.file(resultFile).exists())
      ? await Bun.file(resultFile).text()
      : "";
    if (resultText === "") {
      const stderr = (await child.stderr).trim().split("\n").slice(-3).join(" ");
      return {
        ok: false,
        code: "crashed",
        message: `the schema step exited ${String(code)} without a result${stderr ? `: ${stderr}` : ""}`,
        keptLastGood: lastGood,
      };
    }
    const result = JSON.parse(resultText) as ChildResult;
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        message: result.message,
        ...(result.file !== undefined ? { file: result.file } : {}),
        keptLastGood: lastGood,
      };
    }
    if (existing !== undefined && sameFacts(existing, result.facts)) {
      return { ok: true, facts: existing, path, written: false, superseded: false };
    }
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${String(mine.seq)}.tmp`;
    await Bun.write(temp, `${JSON.stringify(result.facts, null, 2)}\n`);
    // The check and the rename share one synchronous stretch: no newer run
    // can start between them, so an older run never lands after a newer one.
    if (superseded()) {
      await unlink(temp).catch(() => undefined);
      return { ok: true, facts: result.facts, path, written: false, superseded: true };
    }
    await rename(temp, path);
    return { ok: true, facts: result.facts, path, written: true, superseded: false };
  } finally {
    clearTimeout(timer);
    if (latestByRoot.get(root) === mine) mine.kill = undefined;
    await unlink(resultFile).catch(() => undefined);
  }
}
