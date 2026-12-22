/**
 * Schema sync for the `oke dev` one-shot start: ensures the compose artefacts,
 * then pushes an OKModel app with `okm push`. Data planes stay isolated — no row
 * copying.
 */

import { resolve } from "node:path";
import type { ConfigEnv, OkeConfig } from "../config/index.ts";
import {
  DEFAULT_DOCKER_DIR,
  deriveInfrastructure,
  loadExistingStackControls,
  loadExistingStackCredentials,
  stackAppSlug,
  stackInstanceId,
  writeDerivedFiles,
  writeStackCredentialsCache,
} from "../docker/index.ts";
import { loadOkeConfig, resolveImages } from "./load-config.ts";

/** Options for {@link syncDevSchema}. */
export interface DevSchemaSyncOptions {
  /** Write output (default: stdout). */
  readonly write?: (text: string) => void;
  /** Injectable push (tests). Default: `okm push` for an OKModel app, nothing otherwise. */
  readonly pushFn?: (cwd: string, env: ConfigEnv) => Promise<number>;
  /** Derive docker infra without running compose (tests). */
  readonly dryRun?: boolean;
  /**
   * Skip the “compose env ready” line — `oke dev -d` already brought the
   * stack up and prints {@link import("../term.ts").formatStackSummary}.
   */
  readonly quietComposeReady?: boolean;
  /** Set when the app is on OKModel: the push is `okm push` (`./okmodel/dev-push.ts`). */
  readonly okmodel?: {
    /** The schema file to name in a failure line. */
    readonly schemaFile?: () => string | undefined;
  };
}

/** Outcome of {@link syncDevSchema}. */
export interface DevSchemaSyncResult {
  readonly env: ConfigEnv;
  /** False for an app with no schema to push (not on OKModel). */
  readonly pushed: boolean;
  readonly code: number;
  /** The status line of an OKModel push. */
  readonly line?: string;
}

/**
 * Ensure docker compose artefacts + credentials exist. Fails loudly with a
 * clear hint when images are not configured (no silent retry loop).
 *
 * @param cwd - Project root
 * @param config - Loaded oke config
 * @param write - Output
 */
async function ensureDockerStack(
  cwd: string,
  config: OkeConfig,
  write: (text: string) => void,
  quietComposeReady = false,
): Promise<void> {
  const images = resolveImages(config);
  if (Object.keys(images).length === 0) {
    throw new Error(
      "docker mode: no images configured — set `images` in oke.config.ts (or prod drivers postgres/redis for defaults)",
    );
  }
  const roles = Object.keys(images);
  const instanceId = stackInstanceId(cwd);
  const appSlug = stackAppSlug(cwd);
  const credentials = await loadExistingStackCredentials(cwd, roles);
  const controls = await loadExistingStackControls(cwd);
  const derived = deriveInfrastructure({
    images,
    app: appSlug,
    prod: false,
    includeApp: false,
    composeDir: DEFAULT_DOCKER_DIR,
    instanceId,
    ...(credentials ? { credentials } : {}),
    ...(controls ? { controls } : {}),
    host: "127.0.0.1",
  });
  await writeDerivedFiles(derived, resolve(cwd, DEFAULT_DOCKER_DIR), { writeStackEnv: true });
  await writeStackCredentialsCache(instanceId, derived.stackEnv);
  if (!quietComposeReady) {
    write(
      "oke: docker compose env ready under .env.local (start containers with `oke dev` or docker compose up)\n",
    );
  }
}

/**
 * Ensure artefacts and push schema for an env.
 * Returns a one-line summary outcome. Docker mode also ensures compose env
 * exists (merges stack keys into `.env.local`) before pushing to the live DB.
 *
 * @param cwd - Project root
 * @param env - Target {@link ConfigEnv} (`dev` for compose, `test` for laptop)
 * @param options - Injectables
 */
export async function syncDevSchema(
  cwd: string,
  env: ConfigEnv,
  options: DevSchemaSyncOptions = {},
): Promise<DevSchemaSyncResult> {
  const write = options.write ?? ((t) => process.stdout.write(t));
  const loaded = await loadOkeConfig(cwd).catch(() => null);
  const config = loaded?.config;

  const okmodel = options.okmodel;

  if (env === "dev") {
    if (!config) {
      throw new Error("docker mode: oke.config.ts not found");
    }
    await ensureDockerStack(cwd, config, write, options.quietComposeReady === true);
  }

  if (options.pushFn !== undefined) {
    const code = await options.pushFn(cwd, env);
    return { env, pushed: code === 0, code };
  }
  if (okmodel === undefined) return { env, pushed: false, code: 0 };

  const { createOkModelDevPush } = await import("./okmodel/dev-push.ts");
  const result = await createOkModelDevPush({
    cwd,
    ...(okmodel.schemaFile !== undefined ? { schemaFile: okmodel.schemaFile } : {}),
  })("okm push (dev)");
  return { env, pushed: result.ok, code: result.code, line: result.line };
}
