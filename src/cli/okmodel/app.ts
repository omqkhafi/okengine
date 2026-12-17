/**
 * The OKModel path of the CLI: which apps are on it, which `okmodel` they run,
 * and which database target a command uses.
 *
 * An app is on the OKModel path when it has an `okmodel.config.ts` whose schema
 * module exports an OKModel schema (the facts step says so). Every other app
 * keeps the Drizzle path. Nothing here loads `okmodel`, the schema module, or a
 * child process unless the app has the config file.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { ConfigEnv } from "../../config/index.ts";
import { findOkModelConfig } from "../../schema-facts/read.ts";
import type { RefreshFactsResult } from "../../schema-facts/run.ts";
import { isNotOkModelFailure, type SchemaFacts } from "../../schema-facts/types.ts";
import { composeEnvFor, databaseUrlOverlay } from "../drizzle-env.ts";

/** An app on the OKModel path. */
export interface OkModelApp {
  /** Config file name beside the app root. */
  readonly config: string;
  /** From the facts step. Absent while the schema module fails to run (a mid-edit). */
  readonly facts?: SchemaFacts;
  /** The facts step failed; the schema module has an error. */
  readonly schemaError?: { readonly message: string; readonly file?: string };
}

/**
 * Decide the path for one app.
 *
 * Cheap for a legacy app: four `existsSync` calls. For an app with
 * `okmodel.config.ts` it runs the facts step once (a child process).
 *
 * @param cwd - App root
 * @param refresh - The facts step (tests)
 * @returns The app, or `undefined` for a legacy app
 */
export async function detectOkModelApp(
  cwd: string,
  refresh?: (rootDir: string) => Promise<RefreshFactsResult>,
): Promise<OkModelApp | undefined> {
  const config = findOkModelConfig(cwd);
  if (config === undefined) return undefined;
  const run = refresh ?? (await import("../../schema-facts/run.ts")).refreshSchemaFacts;
  const step = await run(cwd);
  if (step.ok) return { config, facts: step.facts };
  if (isNotOkModelFailure(step.code)) return undefined;
  return {
    config,
    schemaError: { message: step.message, ...(step.file !== undefined ? { file: step.file } : {}) },
  };
}

/** The app's own `okmodel` install. */
export interface OkModelInstall {
  /** Absolute path of `okmodel/migrate` (the programmatic API). */
  readonly migrate: string;
  /** Absolute path of the `okm` CLI script. */
  readonly okm: string;
  readonly version: string;
}

/** `okmodel` is not installed where the app resolves it. */
export class OkModelNotInstalledError extends Error {
  /** @param cwd - App root */
  constructor(cwd: string) {
    super(`okmodel is not installed in ${cwd}; add it with \`bun add okmodel\``);
    this.name = "OkModelNotInstalledError";
  }
}

/**
 * Find the `okmodel` the app installed: no network, no `bunx` download, and not
 * the copy `okengine` itself may carry as a dev dependency.
 *
 * @param cwd - App root
 * @throws OkModelNotInstalledError when the app does not resolve it
 */
export function resolveOkModel(cwd: string): OkModelInstall {
  let migrate: string;
  try {
    migrate = Bun.resolveSync("okmodel/migrate", cwd);
  } catch {
    throw new OkModelNotInstalledError(cwd);
  }
  // The package root is the nearest directory above the entry with an `okmodel` package.json.
  for (let dir = dirname(migrate); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = resolve(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8")) as {
      name?: string;
      version?: string;
      bin?: Record<string, string>;
    };
    if (pkg.name !== "okmodel") continue;
    const bin = pkg.bin?.okm;
    if (bin === undefined) break;
    return { migrate, okm: resolve(dir, bin), version: pkg.version ?? "unknown" };
  }
  throw new OkModelNotInstalledError(cwd);
}

/** The four words of a status row's `state` (`Compat` in `okmodel/migrate`), or `unknown`. */
export type CompatWord = "current" | "behind" | "ahead" | "diverged" | "unknown";

/** The `okmodel/migrate` calls `oke` makes in process. */
export interface MigrateApi {
  /** `Compat`: a row's `state` is one of these frozen objects, so it is compared by identity. */
  readonly Compat: Readonly<Record<Exclude<CompatWord, "unknown">, object>>;
  apply(options?: {
    cwd?: string;
    target?: string;
    allowProtected?: boolean;
    allowPooler?: boolean;
    allowBlocking?: boolean;
  }): Promise<{
    readonly target: string;
    readonly applied: readonly string[];
    readonly text: string;
  }>;
  status(options?: { cwd?: string; target?: string }): Promise<
    readonly {
      readonly target: string;
      /** One of {@link MigrateApi.Compat}; read it with {@link compatWord}. */
      readonly state: object;
      /** Expand or contract, when the state is behind or ahead. */
      readonly kind?: "expand" | "contract";
      readonly pending: readonly string[];
      readonly text: string;
    }[]
  >;
}

/**
 * The word of a status row's `state`.
 *
 * @param api - From {@link loadMigrateApi}: the `Compat` of the okmodel the app installed
 * @param state - A row's `state`
 */
export function compatWord(api: MigrateApi, state: object): CompatWord {
  const words = ["current", "behind", "ahead", "diverged"] as const;
  return words.find((word) => api.Compat[word] === state) ?? "unknown";
}

/**
 * Load the app's `okmodel/migrate`.
 *
 * @param install - From {@link resolveOkModel}
 */
export async function loadMigrateApi(install: OkModelInstall): Promise<MigrateApi> {
  return (await import(pathToFileURL(install.migrate).href)) as MigrateApi;
}

/**
 * Env a command runs under: the process env, plus `DATABASE_URL` from `.env.local`
 * for `dev` (the overlay `oke db` applies for drizzle-kit). `okmodel.config.ts`
 * reads it.
 *
 * @param cwd - App root
 * @param env - Active {@link ConfigEnv}
 */
export async function okModelEnvOverlay(
  cwd: string,
  env: ConfigEnv,
): Promise<Record<string, string>> {
  return databaseUrlOverlay(await composeEnvFor(cwd, env));
}

/** A target the config declares, or the reason none is chosen. */
export type TargetChoice =
  | { readonly ok: true; readonly target?: string }
  | { readonly ok: false; readonly message: string };

/** One target `okmodel.config.ts` declares. The URL is a secret: read it, never print it. */
export interface DeclaredTarget {
  /** `default` for `database`, else the key of `targets`. */
  readonly name: string;
  readonly url?: string;
  readonly protected: boolean;
}

/**
 * The targets `okmodel.config.ts` declares. Loads the config under the env
 * overlay (it reads `DATABASE_URL`). `undefined` when the config does not load.
 *
 * @param cwd - App root
 * @param overlay - Env the config is loaded under
 */
export async function loadTargets(
  cwd: string,
  overlay: Readonly<Record<string, string>>,
): Promise<readonly DeclaredTarget[] | undefined> {
  const name = findOkModelConfig(cwd);
  if (name === undefined) return undefined;
  const { applyEnvOverlay } = await import("../drizzle-env.ts");
  const restore = applyEnvOverlay(overlay);
  try {
    const url = `${pathToFileURL(resolve(cwd, name)).href}?t=${String(Date.now())}`;
    const mod = (await import(url)) as {
      default?: { database?: unknown; targets?: Record<string, unknown> };
    };
    const config = mod.default;
    if (config === undefined) return undefined;
    // `database` counts when the key is there, even if the env var it reads is unset.
    const entries: [string, unknown][] =
      config.targets !== undefined
        ? Object.entries(config.targets)
        : "database" in config
          ? [["default", config.database]]
          : [];
    return entries.map(([targetName, input]) => {
      const rich =
        typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
      const urlValue = typeof input === "string" ? input : rich.url;
      return {
        name: targetName,
        ...(typeof urlValue === "string" && urlValue !== "" ? { url: urlValue } : {}),
        protected: rich.protected === true,
      };
    });
  } catch {
    return undefined;
  } finally {
    restore();
  }
}

/**
 * Pick the database target.
 *
 * `--target` wins. Otherwise a config with one target needs none, and a config
 * with several uses the one named `dev` for `dev` only: a test or prod run never
 * guesses (OKModel refuses with OKM1853 and says to pass `--target`).
 *
 * @param explicit - `--target`
 * @param env - Active {@link ConfigEnv}
 * @param declared - Target names, from {@link loadTargets}
 */
export function chooseTarget(
  explicit: string | undefined,
  env: ConfigEnv,
  declared: readonly string[] | undefined,
): TargetChoice {
  if (explicit !== undefined) return { ok: true, target: explicit };
  if (declared === undefined || declared.length <= 1) return { ok: true };
  if (env === "dev") {
    return declared.includes("dev")
      ? { ok: true, target: "dev" }
      : {
          ok: false,
          message: `okmodel.config.ts has ${String(declared.length)} targets (${declared.join(", ")}) and none is named "dev"; name the development target "dev" or pass --target`,
        };
  }
  return { ok: true };
}
