/**
 * `oke dev` — keep `.oke/schema-facts.json` current while files change.
 *
 * The facts step runs before every Manifest extraction that follows a change
 * in the schema module's directory (and once at start). A schema that throws
 * mid-edit keeps the last good facts and prints one line naming the file.
 */
import { dirname, relative, resolve, sep } from "node:path";

import { findOkModelConfig } from "../schema-facts/read.ts";
import type { RefreshFactsResult } from "../schema-facts/run.ts";
import { isNotOkModelFailure } from "../schema-facts/types.ts";

/** The running step of one `oke dev` session. */
export interface DevSchemaFacts {
  /** The app has an `okmodel.config.ts`. */
  readonly enabled: boolean;
  /**
   * The app is on the OKModel path: it has the config, and no run has said its
   * schema module is not an OKModel schema. True before the first run.
   */
  okmodel(): boolean;
  /** The schema file to name in a status line: the module, else the file a failure named, else the config. */
  file(): string | undefined;
  /** Run the step now. Never throws; failures are written as one status line. */
  refresh(): Promise<void>;
  /**
   * True when a change at `path` (relative to the project root) can change the
   * schema: its module, or a file beside or under it. Everything counts until
   * a first run says where the module is. A module directly in `src/` counts
   * as that one file, not the whole tree.
   *
   * @param path - Changed path, relative to the project root
   */
  touches(path: string): boolean;
  /** Directory of the schema module when it sits outside `src/` (needs its own watcher). */
  extraWatchDir(): string | undefined;
}

/**
 * @param cwd - Project root
 * @param report - Writes one status line
 * @param refresh - The step (default: the real one, loaded on first use)
 */
export function createDevSchemaFacts(
  cwd: string,
  report: (message: string) => void,
  refresh?: (rootDir: string) => Promise<RefreshFactsResult>,
): DevSchemaFacts {
  const enabled = findOkModelConfig(cwd) !== undefined;
  // The schema module: from a good run, else from a run that failed inside it.
  let source: string | undefined;
  let failedFile: string | undefined;
  let notOkModel = false;
  let lastReported = "";

  return {
    enabled,
    okmodel: () => enabled && !notOkModel,
    file: () => source ?? failedFile ?? findOkModelConfig(cwd),
    async refresh() {
      if (!enabled) return;
      const run = refresh ?? (await import("../schema-facts/run.ts")).refreshSchemaFacts;
      const result = await run(cwd);
      if (result.ok) {
        source = result.facts.source?.path ?? source;
        notOkModel = false;
        lastReported = "";
        return;
      }
      if (result.code === "superseded") return;
      if (isNotOkModelFailure(result.code)) notOkModel = true;
      failedFile = result.file ?? failedFile;
      if (result.code === "throws" || result.code === "describe") source ??= result.file;
      const line = `schema facts: ${result.file ? `${result.file}: ` : ""}${result.message}${
        result.keptLastGood ? " (keeping the last good facts)" : ""
      }`;
      if (line === lastReported) return;
      lastReported = line;
      report(line);
    },
    touches(path) {
      if (!enabled) return false;
      if (source === undefined) return true;
      const normal = path.replaceAll("\\", "/");
      const dir = dirname(source).replaceAll("\\", "/");
      if (dir === "src") return normal === source;
      return dir === "." ? normal === source : normal === dir || normal.startsWith(`${dir}/`);
    },
    extraWatchDir() {
      if (!enabled || source === undefined) return undefined;
      const dir = resolve(cwd, dirname(source));
      const rel = relative(resolve(cwd, "src"), dir);
      const inside = rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`));
      return inside || dirname(source) === "." ? undefined : dir;
    },
  };
}
