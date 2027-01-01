/**
 * {@link runDev}: the order of a dev session, from preflight to keep-alive.
 *
 * @module
 */

import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { APP_PORT, CONSOLE_PORT, DOCS_MCP_PORT, MCP_PORT } from "../../runtime/types.ts";
import {
  createAnchoredBoard,
  createBootProgress,
  devStatusFromAiPhase,
  formatCliChrome,
  formatDevBanner,
  formatStatusLine,
  type BootProgress,
  type DevStatus,
} from "../../term.ts";
import { resolveDevAutoPush } from "../db-auto-push.ts";
import {
  buildDevHeroSnapshot,
  formatHeroSystemLine,
  resolveDevProfile,
  resolveDevRuntimeEnv,
} from "../hero-meta.ts";
import { loadOkeConfig } from "../load-config.ts";
import { resolveDevPorts } from "../ports.ts";
import { writeDevSessionLock } from "../dev-session-lock.ts";
import { createBootBoardPainter, paintReadyChrome, type DevBoardState } from "./board.ts";
import { captureBootWarnings } from "./boot-warnings.ts";
import { buildChildEnv, createProcessEnvOverlay, hydrateParentEnv } from "./env.ts";
import { tryLoadProjectManifest } from "./manifest.ts";
import { assertDockerDaemon } from "./preflight.ts";
import { askSeedAtBoot, askVaultGapsAtBoot, syncSchemaAtBoot } from "./schema.ts";
import { installDevShutdown } from "./shutdown.ts";
import { startDevStack, type LoadedDevConfig } from "./stack.ts";
import { resolveSurfaceServers, startConsoleViteSidecar, startDevSurfaces } from "./surfaces.ts";
import type { DevOptions, DevPlan, DevResult, DevSession } from "./types.ts";
import { createSchemaAutoPush, startDevWatchers, type SchemaPushState } from "./watchers.ts";

/**
 * Prepare (and optionally run) a dev session.
 *
 * @param options - Flags
 */
export async function runDev(options: DevOptions = {}): Promise<DevResult> {
  /** Reassigned to {@link createAnchoredBoard} wrap after the status board paints. */
  let write: (text: string) => void = options.write ?? ((t) => process.stdout.write(t));
  const chromeWrite = (t: string) => write(formatCliChrome(t));
  /**
   * `docker compose ps` runner for live / default health polls.
   * Explicit inject wins; otherwise a `composeHealth` inject implies tests —
   * never shell out to a real `docker` binary.
   */
  const composeHealthRun =
    options.composeHealthRun ??
    (options.composeHealth ? async (): Promise<string> => "[]" : undefined);
  const { bootNotices, restoreWarn, markChromeReady } = captureBootWarnings((text) => write(text));
  const cwd = options.cwd ?? process.cwd();

  // One-shot `.adopt()` barrel regen for the session — real file on disk
  // (`src/flows/index.ts`), written atomically (tmp → rename) before the
  // entry is resolved/imported below so a freshly-added flows unit is
  // adoptable without a hand edit. Best-effort like `syncDevSchema` below:
  // a project with no `src/flows` yet (or a synthetic test tree) never
  // blocks the dev session.
  const syncAdoptBarrel =
    options.syncAdoptBarrel ??
    (async (root: string) => {
      const { generateAdoptBarrel, writeAdoptBarrel } =
        await import("../../compiler/generate-adopt.ts");
      const { source, units } = await generateAdoptBarrel({ rootDir: root });
      await writeAdoptBarrel(root, source);
      return units;
    });
  try {
    await syncAdoptBarrel(cwd);
  } catch (err) {
    // Best-effort: boot-time assertAdoptBarrelFresh (rootDir opt-in) is the real gate.
    // Still surface so a broken generator is not fully silent in the boot log.
    write(
      formatStatusLine(
        `.adopt() barrel sync skipped — ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }

  const preferredApp = options.appPort ?? Number(Bun.env.PORT ?? APP_PORT);
  const preferredConsole = options.consolePort ?? CONSOLE_PORT;
  const preferredMcp = options.mcpPort ?? MCP_PORT;
  const preferredDocsMcp = options.docsMcpPort ?? DOCS_MCP_PORT;
  // Explicit overrides (incl. `0` ephemeral) skip probing; otherwise +1 until free.
  const ports =
    options.appPort !== undefined ||
    options.consolePort !== undefined ||
    options.mcpPort !== undefined ||
    options.docsMcpPort !== undefined
      ? {
          app: preferredApp,
          console: preferredConsole,
          mcp: preferredMcp,
          docsMcp: preferredDocsMcp,
        }
      : await resolveDevPorts({
          app: preferredApp,
          console: preferredConsole,
          mcp: preferredMcp,
          docsMcp: preferredDocsMcp,
        });
  const appPort = ports.app;
  const consolePort = ports.console;
  const mcpPort = ports.mcp;
  const docsMcpPort = ports.docsMcp;
  const keepAlive = options.keepAlive ?? true;

  let entry = options.entry;
  if (!entry) {
    for (const c of ["src/app.ts", "src/index.ts", "index.ts", "app.ts"]) {
      if (await Bun.file(resolve(cwd, c)).exists()) {
        entry = c;
        break;
      }
    }
  }
  if (!entry) {
    console.error("oke dev: no entry found (src/app.ts)");
    restoreWarn();
    return { code: 1 };
  }

  // Fail fast when the Docker daemon is down (skip on dryRun / injected compose).
  if (!options.dryRun) {
    const probe = options.assertDocker ?? (options.composeUp ? async () => {} : assertDockerDaemon);
    try {
      await probe();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      restoreWarn();
      return { code: 1 };
    }
  }

  // Paint chrome immediately so docker/vault work is never a blank 6s wait.
  let okeVersion = "0.0.0";
  try {
    const pkg = (await Bun.file(resolve(import.meta.dir, "../../../package.json")).json()) as {
      version?: string;
    };
    if (typeof pkg.version === "string") okeVersion = pkg.version;
  } catch {
    // Inconsequential: banner version only — shipped binaries may not sit next to package.json.
  }
  const earlyProfile = resolveDevProfile({ docker: true, nodeEnv: "development" });
  write(
    formatDevBanner({
      profile: earlyProfile,
      runtimeEnv: resolveDevRuntimeEnv(earlyProfile),
      system: formatHeroSystemLine(),
      version: okeVersion,
    }),
  );
  /** Ephemeral compose/vault/health/AI lines — cleared before the final board. */
  const bootProgress: BootProgress = createBootProgress(write);

  /** Background AI model poller — cancelled in `stop()`. */
  let stopAiModelWatch: (() => void) | null = null;
  /** Session compose health poller — cancelled in `stop()`. */
  let stopComposeHealthWatch: (() => void) | null = null;
  /** Start after hero/stack chrome so status lines land in the right place. */
  let pendingAiModelWatch: {
    readonly url: string;
    readonly model: string;
    readonly kind: "openai-compatible";
  } | null = null;
  /** Hero AI status dot (yellow while model loads). */
  let heroAiStatus: DevStatus | undefined;
  let loadedConfig: LoadedDevConfig = null;
  try {
    loadedConfig = (await loadOkeConfig(cwd)).config;
  } catch (err) {
    loadedConfig = null;
    const msg = err instanceof Error ? err.message : String(err);
    // Missing config is common for injectable/`--images` trees; surface parse bugs only.
    if (!/no oke\.config\.ts found/i.test(msg)) {
      write(formatStatusLine(`oke.config.ts load skipped — ${msg}`));
    }
  }

  const { setProcessEnv, restoreProcessEnv } = createProcessEnvOverlay();
  // Before the stack: `okm roles apply` imports the schema, and a signed one reads the key.
  if (!options.dryRun) {
    const { ensureDevContextKey } = await import("../dev-auth-secret.ts");
    setProcessEnv("OKE_CONTEXT_KEY", await ensureDevContextKey(cwd));
  }

  const stack = await startDevStack({
    options,
    cwd,
    loadedConfig,
    write,
    bootProgress,
    composeHealthRun,
    restoreWarn,
  });
  if (stack.code !== undefined) {
    restoreProcessEnv();
    return { code: stack.code };
  }
  loadedConfig = stack.loadedConfig;
  const { stackRoles, composeFiles, stackEnv, dockerStarted, stackSqlDriver, stackKvDriver } =
    stack;

  const plan: DevPlan = {
    entry: resolve(cwd, entry),
    appPort,
    consolePort,
    mcpPort,
    docsMcpPort,
    stackRoles,
    composeFiles,
    stackEnv,
  };

  const heroAiModel =
    stackEnv?.OKE_AI_MODEL?.trim() || process.env.OKE_AI_MODEL?.trim() || undefined;
  // BYO OpenAI-compatible server (LM Studio, llama.cpp, …) — poll readiness
  // without blocking boot. Registry cloud (OpenRouter) has no OKE_AI_URL.
  if (!pendingAiModelWatch) {
    const byoUrl = stackEnv?.OKE_AI_URL?.trim() || process.env.OKE_AI_URL?.trim() || undefined;
    const byoModel = heroAiModel;
    if (byoUrl && byoModel) {
      pendingAiModelWatch = {
        url: byoUrl,
        model: byoModel,
        kind: "openai-compatible",
      };
    }
  }
  // OpenAI-compatible model load can outlive compose health — default AI ● to pending.
  if (pendingAiModelWatch && heroAiStatus === undefined) {
    heroAiStatus = "pending";
  }
  const heroSnapshot = buildDevHeroSnapshot({
    config: loadedConfig,
    docker: true,
    sqlDriver: stackSqlDriver,
    kvDriver: stackKvDriver,
    aiModel: heroAiModel,
    aiStatus: heroAiStatus,
    version: okeVersion,
    nodeEnv: "development",
  });
  const state: DevBoardState = {
    heroAiStatus,
    liveComposeHealth: stack.liveComposeHealth,
    stackAiServiceName: stack.stackAiServiceName,
    pendingStackSummary: stack.pendingStackSummary,
    consoleState: null,
    claimConsoleUrl: undefined,
  };
  const paintBootBoard = createBootBoardPainter({ state, heroSnapshot, heroAiModel });

  // Drop ephemeral progress — final elements + Docker board replaces it.
  bootProgress.clear();
  const bootBoard = createAnchoredBoard(write);
  bootBoard.paint(paintBootBoard(state.heroAiStatus));
  // Track lines printed below the board so live ● repaints stay anchored.
  write = bootBoard.wrapWrite(write);

  if (options.dryRun) {
    restoreProcessEnv();
    bootBoard.stop();
    restoreWarn();
    return { code: 0, plan };
  }

  const repaintBoard = (aiStatus?: DevStatus): void => {
    bootBoard.paint(paintBootBoard(aiStatus ?? state.heroAiStatus));
  };

  if (pendingAiModelWatch) {
    const target = pendingAiModelWatch;
    pendingAiModelWatch = null;
    const { startAiModelWatch } = await import("../../docker/ai-model-status.ts");
    let resolveFirstAi: (() => void) | undefined;
    const firstAiPaint = new Promise<void>((resolve) => {
      resolveFirstAi = resolve;
    });
    let sawAiPaint = false;
    stopAiModelWatch = startAiModelWatch({
      url: target.url,
      model: target.model,
      kind: target.kind,
      onStatus: (_line, status) => {
        const st = devStatusFromAiPhase(status.phase);
        // Container stopped wins over model-phase "loading".
        if (
          state.stackAiServiceName &&
          state.liveComposeHealth.get(state.stackAiServiceName) === "error"
        ) {
          state.heroAiStatus = "error";
          repaintBoard("error");
          if (!sawAiPaint) {
            sawAiPaint = true;
            resolveFirstAi?.();
          }
          return;
        }
        state.heroAiStatus = st;
        // Status ● lives on the board above Logs — not in the log stream.
        repaintBoard(st);
        if (!sawAiPaint) {
          sawAiPaint = true;
          resolveFirstAi?.();
        }
      },
    });
    // Let the first probe repaint AI ● (yellow loading) before we print below.
    await Promise.race([firstAiPaint, Bun.sleep(2_500)]);
  }

  await hydrateParentEnv({ cwd, stackEnv, stackSqlDriver, stackKvDriver, setProcessEnv });

  const { schemaFacts, schemaPushOk, schemaPushFailed } = await syncSchemaAtBoot({
    options,
    cwd,
    write,
    chromeWrite,
  });
  // Nothing after a failed first push can work: stop on its message.
  if (schemaPushFailed) {
    bootBoard.stop();
    restoreProcessEnv();
    restoreWarn();
    return { code: 1 };
  }

  const vaultCode = await askVaultGapsAtBoot({ options, cwd, entry, write, bootBoard });
  if (vaultCode !== 0) {
    bootBoard.stop();
    restoreProcessEnv();
    restoreWarn();
    return { code: vaultCode };
  }

  await askSeedAtBoot({ options, cwd, write, schemaPushOk });

  const autoPushEnabled = resolveDevAutoPush({
    noDbPush: options.noDbPush,
    docker: Boolean(stackEnv),
    configAutoPush: loadedConfig?.db?.autoPush,
  });

  const env = buildChildEnv({
    appPort,
    consolePort,
    mcpPort,
    heroSnapshot,
    stackEnv,
    stackSqlDriver,
    stackKvDriver,
  });
  setProcessEnv("OKE_DEV_REQUEST_LOG", "1");

  const seedManifest =
    options.manifest !== undefined ? options.manifest : await tryLoadProjectManifest(cwd);

  let seedManifestPath: string | undefined;
  if (seedManifest) {
    seedManifestPath = join(tmpdir(), `oke-dev-manifest-${crypto.randomUUID()}.json`);
    await Bun.write(seedManifestPath, `${JSON.stringify(seedManifest)}\n`);
    env.OKE_MANIFEST_PATH = seedManifestPath;
  }

  /** Host → Console WideEvent ingest secret (live Traces bridge). */
  const runsIngestSecret = crypto.randomUUID();

  const pushState: SchemaPushState = { schemaDirty: false, lastSchemaFilename: "" };
  const schemaPush = await createSchemaAutoPush({
    options,
    cwd,
    write: (text) => write(text),
    schemaFacts,
    autoPushEnabled,
    pushState,
  });
  const autoPushRunner = schemaPush.runner;

  const consoleVite = await startConsoleViteSidecar({
    options,
    write,
    appPort,
    consolePort,
    mcpPort,
    docsMcpPort,
  });
  const servers = resolveSurfaceServers({
    options,
    cwd,
    write,
    loadedConfig,
    seedManifest,
    runsIngestSecret,
    consoleVite,
    // A new `src/flows/<unit>/` must be in the barrel, and a changed schema in the
    // database, before the new code boots. A barrel that cannot be generated
    // is reported by that boot.
    beforeBoot: async () => {
      await schemaPush.gate.ensure();
      // After the push, the slow part: a file saved meanwhile is listed too.
      await syncAdoptBarrel(cwd).catch(() => {});
    },
  });
  const {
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
  } = await startDevSurfaces({
    servers,
    state,
    repaintBoard,
    env,
    plan,
    cwd,
    write,
    appPort,
    consolePort,
    mcpPort,
    docsMcpPort,
  });

  const appUrl = app?.url?.origin ?? `http://127.0.0.1:${boundAppPort}`;
  await servers.regen(appUrl);

  paintReadyChrome({
    write,
    bootBoard,
    paintBootBoard,
    state,
    earlyProfile,
    okeVersion,
    bootNotices,
    appPort: boundAppPort,
    consolePort: boundConsolePort,
    mcpPort: mcpServer ? boundMcpPort : null,
    docsMcpPort: docsMcpServer ? boundDocsMcpPort : null,
  });
  markChromeReady();

  // Live ● after the ready board — mid-boot health ticks were rewriting
  // elements/Docker on top of db-push lines and tearing the claim box.
  if (dockerStarted && composeFiles) {
    const { startComposeHealthWatch } = await import("../../docker/compose-health.ts");
    const started = dockerStarted;
    stopComposeHealthWatch = startComposeHealthWatch({
      files: started.files,
      cwd: started.cwd,
      env: started.env,
      run: composeHealthRun,
      intervalMs: 2_000,
      onChange: (map) => {
        state.liveComposeHealth = map;
        if (map.get("ai") === "error") state.heroAiStatus = "error";
        repaintBoard();
      },
    });
  }

  const watchers = await startDevWatchers({
    options,
    cwd,
    state,
    appUrl,
    regen: servers.regen,
    syncAdoptBarrel,
    schemaFacts,
    autoPushEnabled,
    autoPushRunner,
    pushState,
  });

  const stop = installDevShutdown({
    ...watchers,
    options,
    cwd,
    restoreWarn,
    restoreProcessEnv,
    bootBoard,
    autoPushRunner,
    consoleServer,
    mcpServer,
    docsMcpServer,
    stopAiModelWatch,
    stopComposeHealthWatch,
    attachedHost,
    app,
    consoleVite,
    seedManifestPath,
    dockerStarted,
  });

  const session: DevSession = {
    plan: {
      ...plan,
      appPort: boundAppPort,
      consolePort: boundConsolePort,
      mcpPort: boundMcpPort,
      docsMcpPort: boundDocsMcpPort,
    },
    stop,
    appPort: boundAppPort,
    consolePort: boundConsolePort,
    mcpPort: boundMcpPort,
    mcpUrl,
    docsMcpPort: boundDocsMcpPort,
    docsMcpUrl,
    secret,
    sessions,
    consoleState: state.consoleState,
  };

  // Record ownership so a later `oke` TUI can attach without spawning a second stack.
  await writeDevSessionLock(cwd, {
    pid: process.pid,
    ports: {
      app: boundAppPort,
      console: boundConsolePort,
      mcp: boundMcpPort,
      docsMcp: boundDocsMcpPort,
    },
    startedAt: new Date().toISOString(),
    cwd,
  });

  if (options.onReady) await options.onReady(session);

  if (!keepAlive) {
    return { code: 0, plan: session.plan, session };
  }

  // Keep the process alive (Ctrl+C / SIGTERM → session.stop).
  await new Promise(() => {});
  return { code: 0, plan: session.plan, session };
}
