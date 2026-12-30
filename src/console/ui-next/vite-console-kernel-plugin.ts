/**
 * Vite `apply: "serve"` plugin — boots an ephemeral Console kernel on :6533
 * so `bun run dev:console` prints login (or claim) details in the same terminal.
 *
 * Set `OKE_CONSOLE_SEEDED=1` (or `bun run dev:console:seed`) to
 * load the keel Manifest + WideEvent as the Playwright fixture.
 *
 * Set `OKE_CONSOLE_FRESH=1` (or `bun run dev:console:fresh`) to
 * skip the fixed operator and keep first-admin claim open.
 *
 * Requires Vite under Bun (`bunx --bun vite`): Node lacks `import.meta.dir`
 * used by the Console graph.
 */

import type { Plugin, ViteDevServer } from "vite";
import { isPortInUse } from "../../cli/ports.ts";
import type { ConsoleServerHandle } from "../server/serve.ts";
import {
  consoleKernelPort,
  isConsoleFresh,
  isConsoleKernelSkipped,
  isConsoleSeeded,
  UI_NEXT_DEV_OPERATOR,
} from "./ui-next-dev-operator.ts";

/**
 * Load a Console module from its source file.
 *
 * Vite bundles this plugin into a config chunk. A literal `import()` is
 * inlined there, and Bun `import.meta.dir` then points at that chunk, so
 * `lazyRequire` looks for `aot.js` beside the chunk. A variable specifier
 * stays out of the bundle and keeps the real source directory. A static value
 * import is inlined too, so everything that runs the engine comes through here
 * (`vite-config-graph.test.ts`).
 *
 * @param relativePath - Path relative to this plugin file
 */
async function importSource<T>(relativePath: string): Promise<T> {
  const href = new URL(relativePath, import.meta.url).href;
  return (await import(href)) as T;
}

/** Vite SPA URL for ui-next (proxies `/console` → kernel :6533). */
const UI_NEXT_DEV_URL = "http://127.0.0.1:6537";

/**
 * Print post-boot instructions for console-next (operator login or fresh claim).
 *
 * @param log - Vite logger line writer
 * @param options - Mode flags + optional claim code when fresh
 */
function printConsoleNextBanner(
  log: (msg: string) => void,
  options: {
    /** What seeded mode preloaded, `undefined` without a seed. */
    readonly seedSummary: string | undefined;
    readonly fresh: boolean;
    readonly claimCode: string;
  },
): void {
  const { seedSummary, fresh, claimCode } = options;
  log("");
  log(`[oke] console ready`);
  log(`      URL:   ${UI_NEXT_DEV_URL}`);
  if (fresh) {
    log(`      Claim: ${claimCode}`);
    log(`      Mode:  fresh (first-admin claim open)`);
  } else {
    log(`      Login: ${UI_NEXT_DEV_OPERATOR.email} / ${UI_NEXT_DEV_OPERATOR.password}`);
  }
  if (seedSummary !== undefined) {
    log(`      Seed:  ${seedSummary}`);
    if (fresh) {
      log(`      Next:  open URL → claim → Overview (graph + Traces row already present)`);
    } else {
      log(`      Next:  open URL → Sign in → Overview (graph + Traces row already present)`);
    }
  } else if (!fresh) {
    log(`      Tip:   bun run dev:console:seed  — all 8 elements + ~80 lived-in traces`);
  } else {
    log(`      Tip:   bun run dev:console:fresh:seed  — claim + all 8 elements + ~80 traces`);
  }
  log("");
}

/**
 * Start Console beside the ui-next Vite server (dev only, not `vite build`).
 */
export function okeConsoleKernelPlugin(): Plugin {
  let handle: ConsoleServerHandle | null = null;
  let stopping = false;
  let parkedStop: (() => Promise<void>) | null = null;

  const stop = (): void => {
    if (stopping || !handle) return;
    stopping = true;
    try {
      handle.stop(true);
    } catch {
      // ignore
    }
    void parkedStop?.();
    parkedStop = null;
    handle = null;
  };

  return {
    name: "oke-console-kernel",
    apply: "serve",
    async configureServer(server: ViteDevServer) {
      // `oke dev` already bound the kernel — Vite is SPA / HMR only.
      if (isConsoleKernelSkipped()) return;

      if (typeof Bun === "undefined") {
        server.config.logger.error(
          `\n[oke] Run Vite under Bun:\n` +
            `        bunx --bun vite --config src/console/ui-next/vite.config.ts\n` +
            `      (package script \`dev:console\` already does this)\n`,
        );
        process.exit(1);
      }

      const port = consoleKernelPort();
      const hostname = "127.0.0.1";
      const seeded = isConsoleSeeded();
      const fresh = isConsoleFresh();

      if (await isPortInUse(port)) {
        server.config.logger.error(
          `\n[oke] Console port :${port} is already in use.\n` +
            `      Stop the other process, then re-run: bun run ${
              fresh
                ? seeded
                  ? "dev:console:fresh:seed"
                  : "dev:console:fresh"
                : seeded
                  ? "dev:console:seed"
                  : "dev:console"
            }\n`,
        );
        process.exit(1);
      }

      // Local SPA kernel: claim + Vite matter; Channel/OPEN-token honesty
      // lines are noise here (same latch `oke dev` uses on Backend children).
      process.env["OKE_SUPPRESS_BOOT_WARN"] = "1";

      const operators = fresh
        ? undefined
        : await importSource<typeof import("./ui-next-seed-operator.ts")>(
            "./ui-next-seed-operator.ts",
          ).then(async (mod) => (await mod.seedUiNextDevOperator()).store);
      const seed = seeded
        ? await importSource<typeof import("./ui-next-seed.ts")>("./ui-next-seed.ts")
        : null;

      const parked = seeded
        ? await importSource<typeof import("./seed-parked-approval.ts")>(
            "./seed-parked-approval.ts",
          ).then((mod) => mod.bootParkedApproval())
        : null;
      if (parked) parkedStop = () => parked.stop();

      const { serveConsole } =
        await importSource<typeof import("../server/serve.ts")>("../server/serve.ts");
      handle = await serveConsole({
        port,
        hostname,
        cwd: process.cwd(),
        persist: false,
        silentClaim: !fresh,
        env: "test",
        secret: process.env.OKE_CONSOLE_SECRET ?? "oke-console-next-dev-secret",
        ...(operators ? { operators } : {}),
        ...(parked ? { journalStore: parked.store } : {}),
        ...(seed
          ? {
              manifest: seed.UI_NEXT_SEEDED_MANIFEST,
              vaultLayerSeed: seed.UI_NEXT_SEED_VAULT_LAYERS,
            }
          : {}),
      });
      if (parked) {
        handle.console.state.forwardAgent = (request) => parked.fetch(request);
        handle.console.state.afterAgentApproval = () => parked.resume();
        if (parked.log) {
          const { setAgentEventLog } = await importSource<
            typeof import("../../elements/ai/run-events.ts")
          >("../../elements/ai/run-events.ts");
          setAgentEventLog(parked.log);
        }
      }

      if (seed) {
        const runs = handle.console.app.bootResult?.runs;
        if (!runs) {
          throw new Error("console seeded: Console bootResult.runs missing");
        }
        await seed.appendUiNextSeedRun(runs);
        const storeRuntime = await seed.createUiNextSeedRuntime();
        handle.console.state.storeRuntime = storeRuntime;
        // Same thin host substitute as the Playwright fixture — Replay hits
        // real console.traces.replay → runReplay without a project entry.
        handle.console.state.replayTrace = async ({ event, dryRun }) => ({
          output: { replayed: event.id, dryRun, input: event.input ?? null },
        });
        const { bootUiNextSeedInvoke } =
          await importSource<typeof import("./seed-invoke-host.ts")>("./seed-invoke-host.ts");
        const seedInvoke = await bootUiNextSeedInvoke({
          storeRuntime,
          manifest: seed.UI_NEXT_SEEDED_MANIFEST,
        });
        handle.console.state.invokeUserFlow = seedInvoke.invokeUserFlow;
      }

      server.config.logger.info(`[oke] Console ${handle.url}`);
      printConsoleNextBanner(
        (msg) => {
          server.config.logger.info(msg);
        },
        {
          seedSummary: seed?.uiNextSeededSummary(),
          fresh,
          claimCode: handle.console.state.claim.code,
        },
      );

      const onClose = (): void => {
        stop();
      };
      server.httpServer?.once("close", onClose);
      process.once("SIGINT", onClose);
      process.once("SIGTERM", onClose);
    },
  };
}
