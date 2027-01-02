/**
 * Boot-time schema and data steps: facts, one-shot `okm push`, vault gaps, seed.
 *
 * @module
 */

import { formatStatusLine, termColorEnabled, type createAnchoredBoard } from "../../term.ts";
import { createDevSchemaFacts } from "../dev-schema-facts.ts";
import type { DevOptions } from "./types.ts";

/**
 * Refresh schema facts and run the one-shot `okm push`.
 *
 * @param args - Session inputs
 */
export async function syncSchemaAtBoot(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly chromeWrite: (text: string) => void;
}) {
  const { options, cwd, write, chromeWrite } = args;
  // OKModel schema facts: written before the Manifest is extracted, and again
  // whenever a file of the schema changes (see refreshManifestInto). The first
  // run also says whether the session pushes: only an OKModel app has a schema
  // to push (`okm push`).
  const schemaFacts = createDevSchemaFacts(cwd, (message) => write(formatStatusLine(message)));
  if (options.manifest === undefined) await schemaFacts.refresh();
  // One-shot schema sync for the compose (`dev`) profile: `okm push`.
  let schemaPushOk = options.noDbPush === true;
  let schemaPushFailed = false;
  if (!options.noDbPush) {
    const { syncDevSchema } = await import("../dev-schema-sync.ts");
    const configEnv = "dev" as const;
    try {
      const injectedPush = options.dbPush;
      const result = await syncDevSchema(cwd, configEnv, {
        write: chromeWrite,
        quietComposeReady: true,
        ...(injectedPush ? { pushFn: async (projectCwd: string) => injectedPush(projectCwd) } : {}),
        ...(schemaFacts.okmodel() ? { okmodel: { schemaFile: schemaFacts.file } } : {}),
      });
      if (result.line !== undefined) {
        write(
          formatStatusLine(
            result.line,
            termColorEnabled(),
            result.code === 0 ? undefined : "error",
          ),
        );
      } else if (result.pushed || result.code !== 0) {
        write(formatStatusLine(`oke db push (dev) ${result.code === 0 ? "ok" : "failed"}`));
      }
      schemaPushOk = result.code === 0;
      schemaPushFailed = result.code !== 0;
    } catch (err) {
      write(formatDevSchemaSyncFailure(err, "boot"));
      schemaPushFailed = !isBenignDevSchemaEnvSkip(
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return { schemaFacts, schemaPushOk, schemaPushFailed };
}

/**
 * Ask for missing vault contracts before seed / app.
 *
 * @param args - Session inputs and the board to hold while prompting
 * @returns The exit code of the prompt (`0` to continue)
 */
export async function askVaultGapsAtBoot(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly entry: string;
  readonly write: (text: string) => void;
  readonly bootBoard: ReturnType<typeof createAnchoredBoard>;
}): Promise<number> {
  const { options, cwd, entry, write, bootBoard } = args;
  {
    const { maybeAskVaultGaps } = await import("../ask-vault-gaps.ts");
    // The secret prompt owns an open cursor line. A board repaint would
    // move that cursor and split the mask.
    bootBoard.hold();
    let vaultCode = 0;
    try {
      vaultCode = await maybeAskVaultGaps({
        cwd,
        entry,
        write,
        stdinIsTTY: options.stdinIsTTY ?? process.stdin.isTTY,
      });
    } finally {
      bootBoard.release();
    }
    return vaultCode;
  }
}

/**
 * First-time seed ask, only after a successful push (needs live schema).
 *
 * @param args - Session inputs and the push outcome
 */
export async function askSeedAtBoot(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly schemaPushOk: boolean;
}): Promise<void> {
  const { options, cwd, write, schemaPushOk } = args;
  // First-time seed ask only after a successful push (needs live schema).
  if (schemaPushOk && !options.noDbPush) {
    const { maybeAskSeed } = await import("../ask-seed.ts");
    await maybeAskSeed({
      cwd,
      env: "dev",
      write,
      stdinIsTTY: options.stdinIsTTY ?? process.stdin.isTTY,
    });
  }
}

/**
 * Environmental syncDevSchema throws that are fine to soft-skip in the
 * compose (`dev`) boot path — no Store / no docker images yet, etc.
 *
 * @param message - Caught error message
 */
function isBenignDevSchemaEnvSkip(message: string): boolean {
  return (
    message.startsWith("docker mode: oke.config.ts not found") ||
    message.startsWith("docker mode: no images configured")
  );
}

/**
 * Frame a schema-sync failure for the `oke dev` loop: warn loud, soft-skip only
 * known environmental gaps. Never crashes the session.
 *
 * Matches the fail-loud status style used by compose controls (`failed —` +
 * red ●), and ADOPT_BARREL_STALE's "never silent" posture — without turning
 * this path into a hard boot failure.
 *
 * @param err - Caught value from {@link syncDevSchema} / watch push
 * @param context - Boot one-shot vs schema-watch auto-push
 */
export function formatDevSchemaSyncFailure(err: unknown, context: "boot" | "watch"): string {
  const msg = err instanceof Error ? err.message : String(err);
  const color = termColorEnabled();
  if (isBenignDevSchemaEnvSkip(msg)) {
    return formatStatusLine(`oke db push (dev) skipped — ${msg}`, color);
  }
  const label = context === "watch" ? "oke db push (schema change)" : "oke db push (dev)";
  return formatStatusLine(`${label} failed — ${msg}`, color, "error");
}
