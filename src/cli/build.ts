/**
 * `oke build --target edge` — tree-shaken kernel profile.
 */

import { isAbsolute, relative, resolve } from "node:path";

import { findOkModelConfig } from "../schema-facts/read.ts";
import type { RefreshFactsResult } from "../schema-facts/run.ts";

/** Options for {@link runBuild}. */
export interface BuildOptions {
  readonly target?: "bun" | "node" | "edge";
  readonly entry?: string;
  readonly outdir?: string;
  readonly write?: (text: string) => void;
  /** Project root for the `.adopt()` barrel sync (default `process.cwd()`). */
  readonly rootDir?: string;
  /** Inject bun.build (tests). */
  readonly bundle?: (opts: {
    entry: string;
    outdir: string;
    target: "bun" | "node" | "browser";
  }) => Promise<{ success: boolean; logs: string }>;
  /**
   * Inject `.adopt()` barrel regeneration (tests). Default: real
   * `generateAdoptBarrel` + atomic write to `<rootDir>/src/flows/index.ts`
   * (`index.ts.tmp` → rename). Returns the unit names written, for the
   * status line.
   */
  readonly syncAdoptBarrel?: (rootDir: string) => Promise<readonly string[]>;
  /**
   * Inject the selected-driver check (tests). Default: load `oke.config.ts` and
   * fail with OKE1904 when the adapter it selects has no installed driver.
   */
  readonly assertDriver?: (rootDir: string) => Promise<void>;
  /**
   * Inject the OKModel schema-facts step (tests). Default: the real step,
   * run only when the app has an `okmodel.config.ts`.
   */
  readonly refreshSchemaFacts?: (rootDir: string) => Promise<RefreshFactsResult>;
}

/** One bundler message, as `Bun.build` reports it (a `BuildMessage` or `ResolveMessage`). */
interface BundlerMessage {
  readonly message?: string;
  readonly level?: string;
  readonly position?: {
    readonly file?: string;
    readonly line?: number;
    readonly column?: number;
  } | null;
}

/**
 * One line per bundler message: `file:line:column: text`.
 *
 * @param message - A `BuildMessage`, an `Error`, or a string
 * @param rootDir - Paths inside it print relative to it
 */
function formatBundlerMessage(message: unknown, rootDir: string): string {
  if (typeof message === "string") return message;
  const m = (message ?? {}) as BundlerMessage;
  const text = m.message ?? String(message);
  const pos = m.position;
  if (!pos?.file) return text;
  const file = isAbsolute(pos.file) ? relative(rootDir, pos.file) : pos.file;
  const where = `${file.startsWith("..") ? pos.file : file}${pos.line === undefined ? "" : `:${pos.line}${pos.column === undefined ? "" : `:${pos.column}`}`}`;
  return `${where}: ${text}`;
}

/**
 * Every message of a failed bundle. `Bun.build` rejects with an `AggregateError`
 * whose `errors` are the messages (`throw: true`, the default), or resolves with
 * `success: false` and `logs`. Both print every message, never a bare "Bundle failed".
 *
 * @param error - A rejection, or the `logs` of a failed result
 * @param rootDir - Paths inside it print relative to it
 */
export function formatBundlerErrors(error: unknown, rootDir: string): string {
  const list = Array.isArray(error)
    ? error
    : error instanceof AggregateError
      ? error.errors
      : [error];
  const lines = list
    .filter((m) => (m as BundlerMessage | undefined)?.level !== "warning")
    .map((m) => formatBundlerMessage(m, rootDir));
  const text = lines.join("\n");
  return text.trim() === "" || text.trim() === "Bundle failed"
    ? `oke build: the bundler failed without a message (${String(error)})`
    : text;
}

/**
 * `Bun.build` options for a target.
 *
 * Server targets (`bun`, `node`) leave every package external. The app runs
 * from its own `node_modules` (`oke start`, the production image installs
 * them), so bundling them only follows okengine's literal `import()` of every
 * OKModel adapter into drivers the app never installed (`pg`,
 * `@neondatabase/serverless`). The edge target bundles everything: it is the
 * one the kernel size budget measures.
 *
 * @param target - `oke build --target`
 */
export function bundleOptions(target: NonNullable<BuildOptions["target"]>): {
  packages: "bundle" | "external";
  minify: boolean;
} {
  return { packages: target === "edge" ? "bundle" : "external", minify: target === "edge" };
}

/**
 * Regenerate `src/flows/index.ts` from every `src/flows/<unit>/` folder —
 * pre-step for `oke build` (mirrors `oke db`'s `drizzle/`
 * pre-step). A real file on disk, not a virtual module: identical resolution
 * under `oke dev`'s runtime `import()` and `oke build`'s `Bun.build()`
 * (investigated — a virtual-module Bun plugin does not resolve consistently
 * across those two paths). Written atomically so a concurrent reader never
 * sees a torn file.
 *
 * @param rootDir - Project root
 */
async function defaultSyncAdoptBarrel(rootDir: string): Promise<readonly string[]> {
  const { generateAdoptBarrel, writeAdoptBarrel } = await import("../compiler/generate-adopt.ts");
  const { source, units } = await generateAdoptBarrel({ rootDir });
  await writeAdoptBarrel(rootDir, source);
  return units;
}

/**
 * The selected-driver check. An app with no `oke.config.*` has none to check.
 *
 * @param rootDir - Project root
 */
async function defaultAssertDriver(rootDir: string): Promise<void> {
  const { loadOkeConfig } = await import("./load-config.ts");
  let config;
  try {
    config = (await loadOkeConfig(rootDir)).config;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("oke: no oke.config.ts found")) return;
    throw err;
  }
  const { assertSelectedDriverInstalled } = await import("./build-drivers.ts");
  assertSelectedDriverInstalled(config, rootDir);
}

/**
 * Build a deployable bundle. Edge target aims at the &lt;17 kB kernel budget.
 *
 * @param options - Target / entry
 */
export async function runBuild(options: BuildOptions = {}): Promise<number> {
  const write = options.write ?? ((t) => process.stdout.write(t));
  const target = options.target ?? "bun";
  const rootDir = options.rootDir ?? process.cwd();
  const entry = resolve(rootDir, options.entry ?? "src/app.ts");
  const outdir = resolve(rootDir, options.outdir ?? "dist");
  const bunTarget = target === "edge" ? "browser" : target === "node" ? "node" : "bun";

  const bundle =
    options.bundle ??
    (async ({ entry: e, outdir: o, target: t }) => {
      try {
        const result = await Bun.build({
          entrypoints: [e],
          outdir: o,
          target: t,
          ...bundleOptions(target),
          sourcemap: "none",
        });
        return {
          success: result.success,
          logs: result.success ? "" : formatBundlerErrors(result.logs, rootDir),
        };
      } catch (err) {
        return { success: false, logs: formatBundlerErrors(err, rootDir) };
      }
    });
  const syncAdoptBarrel = options.syncAdoptBarrel ?? defaultSyncAdoptBarrel;

  try {
    const units = await syncAdoptBarrel(rootDir);
    write(
      `oke build: .adopt() barrel → src/flows/index.ts (${units.length} unit${units.length === 1 ? "" : "s"})\n`,
    );
    if (findOkModelConfig(rootDir) !== undefined) {
      const refresh =
        options.refreshSchemaFacts ?? (await import("../schema-facts/run.ts")).refreshSchemaFacts;
      const step = await refresh(rootDir);
      if (!step.ok) {
        console.error(
          `oke build: schema facts failed${step.file ? ` (${step.file})` : ""}: ${step.message}`,
        );
        return 1;
      }
      write(
        `oke build: schema facts → .oke/schema-facts.json (${step.facts.tables.length} tables, catalog ${step.facts.catalogHash.slice(0, 12)})\n`,
      );
    }
    const assertDriver = options.assertDriver ?? defaultAssertDriver;
    await assertDriver(rootDir);
    const result = await bundle({ entry, outdir, target: bunTarget });
    if (!result.success) {
      console.error(
        result.logs.trim() === ""
          ? "oke build: bundling failed (no message from the bundler)"
          : result.logs,
      );
      return 1;
    }
    write(`oke build: ${target} → ${options.outdir ?? "dist"}\n`);
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/**
 * CLI entry for `oke build`.
 *
 * @param args - Args after `build`
 */
export async function buildCli(args: readonly string[]): Promise<number> {
  let target: BuildOptions["target"] = "bun";
  let entry: string | undefined;
  let outdir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--target" || a === "-t") {
      target = args[++i] as BuildOptions["target"];
    } else if (a === "--entry" || a === "-e") entry = args[++i];
    else if (a === "--outdir" || a === "-o") outdir = args[++i];
    else if (a === "--help" || a === "-h") {
      console.log(`oke build [--target|-t bun|node|edge] [--entry|-e src/app.ts]

Tree-shaken bundle. --target edge aims at the <17 kB kernel budget.
`);
      return 0;
    }
  }
  return runBuild({ target, entry, outdir });
}
