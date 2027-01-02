/**
 * File watchers of a dev session: barrel, client types, Manifest, schema push.
 *
 * @module
 */

import { watch } from "node:fs";
import { resolve } from "node:path";
import type { ConsoleState } from "../../console/server/state.ts";
import { formatStatusLine, termColorEnabled } from "../../term.ts";
import { createDebouncedRunner } from "../db-auto-push.ts";
import type { createDevSchemaFacts } from "../dev-schema-facts.ts";
import type { DevBoardState } from "./board.ts";
import { formatDevSchemaSyncFailure } from "./schema.ts";
import { createDevSchemaGate } from "./schema-gate.ts";
import type { DevOptions, DevWatchFn } from "./types.ts";
import {
  CLIENT_REGEN_DEBOUNCE_MS,
  isClientRegenWatchPath,
  isFlowsTreeWatchPath,
} from "./watch-paths.ts";

/** Shared between the watchers and the debounced runners they trigger. */
export interface SchemaPushState {
  schemaDirty: boolean;
  lastSchemaFilename: string;
}

/**
 * The debounced `okm push` (or injected `dbPush`) after a schema change, and the
 * same push for the app child to wait on before it boots new code.
 *
 * @param args - Session inputs
 */
export async function createSchemaAutoPush(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly schemaFacts: ReturnType<typeof createDevSchemaFacts>;
  readonly autoPushEnabled: boolean;
  readonly pushState: SchemaPushState;
}) {
  const { options, cwd, write, schemaFacts, autoPushEnabled, pushState } = args;
  // An OKModel app pushes through `okm push`, one status line per push (an
  // injected `dbPush` still wins, as for every app).
  const okmodelPush = schemaFacts.okmodel()
    ? (await import("../okmodel/dev-push.ts")).createOkModelDevPush({
        cwd,
        schemaFile: schemaFacts.file,
      })
    : undefined;

  const push = async (): Promise<boolean> => {
    options.onDbAutoPush?.(pushState.lastSchemaFilename);
    if (okmodelPush !== undefined && options.dbPush === undefined && schemaFacts.okmodel()) {
      const result = await okmodelPush("okm push (schema change)");
      write(formatStatusLine(result.line, termColorEnabled(), result.ok ? undefined : "error"));
      return result.ok;
    }
    if (options.dbPush === undefined) return true;
    write(formatStatusLine("oke db push (schema change)"));
    try {
      return (await options.dbPush(cwd)) === 0;
    } catch (err) {
      // Dev-loop stays up (next save retries) — but definition errors must not look like a quiet skip.
      write(formatDevSchemaSyncFailure(err, "watch"));
      return false;
    }
  };

  const gate = createDevSchemaGate({
    cwd,
    touches: (path) => schemaFacts.touches(path),
    extraDir: () => schemaFacts.extraWatchDir(),
    push: autoPushEnabled ? push : async () => true,
  });
  // The session's first push already ran: only a later change pushes again.
  await gate.settled();

  return { gate, runner: createDebouncedRunner(() => gate.ensure()) };
}

/**
 * Watch `src/`, the outside schema directory and the decision lockfile.
 *
 * @param args - Session inputs and the runners to trigger
 */
export async function startDevWatchers(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly state: DevBoardState;
  readonly appUrl: string;
  readonly regen: (appUrl: string) => Promise<void>;
  readonly syncAdoptBarrel: (cwd: string) => Promise<readonly string[]>;
  readonly schemaFacts: ReturnType<typeof createDevSchemaFacts>;
  readonly autoPushEnabled: boolean;
  readonly autoPushRunner: ReturnType<typeof createDebouncedRunner>;
  readonly pushState: SchemaPushState;
}) {
  const { options, cwd, state, appUrl, regen, syncAdoptBarrel, schemaFacts } = args;
  const { autoPushEnabled, autoPushRunner, pushState } = args;

  async function refreshManifestInto(state: ConsoleState | null): Promise<void> {
    if (!state) return;
    if (pushState.schemaDirty) {
      pushState.schemaDirty = false;
      await schemaFacts.refresh();
    }
    try {
      const { extractManifest } = await import("../../compiler/extract.ts");
      const { feedManifest } = await import("../../console/server/live.ts");
      const next = await extractManifest({ rootDir: cwd });
      feedManifest(state, next);
    } catch {
      // Inconsequential while watching: mid-edit parse failures are expected on every
      // keystroke — keep the last good Manifest. Logging here would flood the Logs pane.
    }
  }

  const watchFs: DevWatchFn =
    options.watchFs ?? ((path, watchOptions, listener) => watch(path, watchOptions, listener));
  // Trailing timer, always re-armed. A burst resets the window and still
  // fires once after it goes quiet — a timestamp check that only `return`s
  // drops the save and never regenerates.
  const clientRegen = createDebouncedRunner(() => {
    void regen(appUrl);
  }, CLIENT_REGEN_DEBOUNCE_MS);
  const manifestRefresh = createDebouncedRunner(() => {
    void refreshManifestInto(state.consoleState);
  }, CLIENT_REGEN_DEBOUNCE_MS);
  const watcher = watchFs(resolve(cwd, "src"), { recursive: true }, (_event, filename) => {
    const rel = (filename?.toString() ?? "").replace(/\\/g, "/");
    if (isFlowsTreeWatchPath(rel)) {
      void syncAdoptBarrel(cwd);
    }
    if (isClientRegenWatchPath(rel)) {
      clientRegen.trigger();
    }
    // Only live-extract when the host did not pin a Manifest (tests).
    if (options.manifest === undefined) {
      if (schemaFacts.touches(`src/${rel}`)) pushState.schemaDirty = true;
      manifestRefresh.trigger();
    }
    // A push follows a change of the schema module or a file beside it.
    const pushes = schemaFacts.touches(`src/${rel}`);
    if (autoPushEnabled && pushes) {
      pushState.lastSchemaFilename = filename?.toString() ?? "schema.ts";
      autoPushRunner.trigger();
    }
  });
  // A schema module outside `src/` (`db/schema.ts`) has its own watcher.
  const schemaDir = options.manifest === undefined ? schemaFacts.extraWatchDir() : undefined;
  const schemaWatcher =
    schemaDir === undefined
      ? undefined
      : watchFs(schemaDir, { recursive: true }, (_event, filename) => {
          pushState.schemaDirty = true;
          manifestRefresh.trigger();
          if (autoPushEnabled && schemaFacts.okmodel()) {
            pushState.lastSchemaFilename = filename?.toString() ?? "schema.ts";
            autoPushRunner.trigger();
          }
        });
  const { watchDecisionLockfile } = await import("../decision-lock-watch.ts");
  const decisionLockWatch = watchDecisionLockfile(cwd);

  return { clientRegen, manifestRefresh, watcher, schemaWatcher, decisionLockWatch };
}
