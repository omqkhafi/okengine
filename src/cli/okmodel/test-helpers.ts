/**
 * Test helper for the OKModel CLI suites: a real OKModel app in a temp directory.
 * The app resolves `okmodel` through a link to this repo's `node_modules`, like
 * an app that installed it.
 */
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { OkmChildResult, OkmSpawn } from "./okm.ts";

const repoNodeModules = new URL("../../../node_modules", import.meta.url).pathname;

/** A schema module: one table, optionally more columns. */
export function notesSchema(extra = "", tables = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
const notes = table("notes", { id: t.identity(), title: t.text()${extra} });
${tables}
export const appSchema = schema({ tables: [notes${tables === "" ? "" : ", tags"}] });
`;
}

/** The second table of {@link notesSchema}. */
export const TAGS_TABLE = `const tags = table("tags", { id: t.identity(), label: t.text() });`;

/** An OKModel app on disk. */
export interface OkModelFixture {
  readonly root: string;
  /** Write `db/schema.ts`. */
  schema(source: string): Promise<void>;
  /** Write `.env.local` (the `dev` overlay) with one `DATABASE_URL`. */
  envLocal(url: string): Promise<void>;
  cleanup(): Promise<void>;
}

/** Options for {@link okModelApp}. */
export interface OkModelAppOptions {
  /** The env var `okmodel.config.ts` reads the URL from (default `DATABASE_URL`). */
  readonly urlVar?: string;
  /** Extra source for `okmodel.config.ts`'s object (e.g. `targets`). */
  readonly config?: string;
  /** Where the schema module lives, relative to the app root (default `db/schema.ts`). */
  readonly schemaFile?: string;
}

/**
 * Create an OKModel app: `okmodel.config.ts` reading its URL from the env,
 * `db/schema.ts`, `src/app.ts`.
 *
 * @param options - Env var and config
 */
export async function okModelApp(options: OkModelAppOptions = {}): Promise<OkModelFixture> {
  const root = await mkdtemp(join(tmpdir(), "oke-okmodel-"));
  const schemaFile = options.schemaFile ?? "db/schema.ts";
  await mkdir(dirname(join(root, schemaFile)), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await symlink(repoNodeModules, join(root, "node_modules"));
  const urlVar = options.urlVar ?? "DATABASE_URL";
  await Bun.write(
    join(root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./${schemaFile}",
  ${options.config ?? `database: process.env.${urlVar}!,`}
});
`,
  );
  await Bun.write(join(root, schemaFile), notesSchema());
  await Bun.write(join(root, "src/app.ts"), "export {};\n");
  return {
    root,
    schema: async (source) => {
      await Bun.write(join(root, schemaFile), source);
    },
    envLocal: async (url) => {
      await Bun.write(join(root, ".env.local"), `DATABASE_URL=${url}\n`);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/**
 * What no output may carry: the URL, and its credentials as they sit in a URL
 * (`user:password@`; a bare password can be an ordinary word such as `postgres`).
 *
 * @param url - A database URL
 */
export function secretsIn(url: string): string[] {
  const parsed = new URL(url);
  return [url, `${parsed.username}:${parsed.password}@`];
}

/**
 * Assert-friendly: the secrets text carries, or `[]`.
 *
 * @param text - Output
 * @param url - A database URL
 */
export function leaks(text: string, url: string): string[] {
  const found = secretsIn(url).filter((secret) => text.includes(secret));
  if (/postgres(?:ql)?:\/\//i.test(text)) found.push("a postgres:// URL");
  return found;
}

/**
 * An `okm` launcher whose child finishes with what `run` returns (or rejects with
 * what it throws) and ignores `kill`: for tests that never reach the time limit.
 *
 * @param run - Answers one call
 */
export function finishes(
  run: (...call: Parameters<OkmSpawn>) => OkmChildResult | Promise<OkmChildResult>,
): OkmSpawn {
  return (script, args, options) => ({
    exited: Promise.resolve().then(() => run(script, args, options)),
    kill() {},
  });
}

/** A launcher whose children run until a signal ends them: see {@link hangingOkm}. */
export interface HangingOkm {
  readonly spawn: OkmSpawn;
  /** Every signal any child got, in order. */
  readonly signals: string[];
  /** One entry per spawn: `true` once that child has exited. */
  readonly exited: boolean[];
  /** Children running now. */
  running(): number;
  /** End every child that is still running, as a crash would. */
  releaseAll(): void;
}

/**
 * A launcher whose children never finish by themselves. A child exits `exitAfterMs`
 * after the first signal in `diesOn` (`never`: it ignores them all, until `releaseAll`).
 * The first `hangs` spawns (default 1) hang; the ones after answer `later`, if given.
 *
 * @param options - Which signals end a child, and how long that takes
 */
export function hangingOkm(
  options: {
    readonly diesOn?: readonly ("SIGTERM" | "SIGKILL")[];
    readonly exitAfterMs?: number;
    readonly hangs?: number;
    readonly later?: OkmChildResult;
  } = {},
): HangingOkm {
  const diesOn = options.diesOn ?? ["SIGTERM", "SIGKILL"];
  const signals: string[] = [];
  const exited: boolean[] = [];
  const ends: (() => void)[] = [];
  let live = 0;
  let calls = 0;
  const spawn: OkmSpawn = () => {
    const index = calls++;
    if (index >= (options.hangs ?? 1) && options.later !== undefined) {
      live += 1;
      exited.push(false);
      return {
        exited: Bun.sleep(5).then(() => {
          live -= 1;
          exited[index] = true;
          return options.later!;
        }),
        kill() {},
      };
    }
    live += 1;
    exited.push(false);
    let end!: () => void;
    const done = new Promise<OkmChildResult>((resolve) => {
      end = () => {
        if (exited[index]) return;
        live -= 1;
        exited[index] = true;
        resolve({ exit: 143, stdout: "", stderr: "" });
      };
    });
    ends.push(end);
    return {
      exited: done,
      kill(signal = "SIGTERM") {
        signals.push(signal);
        if (diesOn.includes(signal)) setTimeout(end, options.exitAfterMs ?? 5);
      },
    };
  };
  return {
    spawn,
    signals,
    exited,
    running: () => live,
    releaseAll: () => ends.forEach((e) => e()),
  };
}
