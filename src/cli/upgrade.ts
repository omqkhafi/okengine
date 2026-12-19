/**
 * `oke upgrade` — run codemods for a breaking change, print the diff.
 */

import { diff } from "bun";
import { runCodemods, type CodemodChange } from "../upgrade/codemods.ts";

/** One file rewrite produced by a codemod. */
export type UpgradeChange = CodemodChange;

/** Options for {@link runUpgrade}. */
export interface UpgradeOptions {
  readonly cwd?: string;
  readonly write?: (text: string) => void;
  /** Apply without writing (print diff only). Default true for safety. */
  readonly dryRun?: boolean;
  /**
   * Codemod runner (tests / versioned transforms).
   *
   * @param cwd - Project root
   */
  readonly runCodemods?: (cwd: string) => Promise<readonly UpgradeChange[]>;
}

/**
 * Run upgrade codemods and print a unified diff.
 *
 * @param options - Cwd / dry-run
 */
export async function runUpgrade(options: UpgradeOptions = {}): Promise<number> {
  const write = options.write ?? ((t) => process.stdout.write(t));
  const cwd = options.cwd ?? process.cwd();
  const dryRun = options.dryRun ?? true;
  const run = options.runCodemods ?? runCodemods;

  try {
    const changes = await run(cwd);
    if (changes.length === 0) {
      write("oke upgrade: no codemods to apply\n");
      return 0;
    }
    for (const c of changes) {
      write(unifiedDiff(c.path, c.before, c.after));
      if (!dryRun) await Bun.write(`${cwd}/${c.path}`, c.after);
    }
    write(
      dryRun
        ? `oke upgrade: ${changes.length} change(s) (dry-run — pass --apply to write)\n`
        : `oke upgrade: applied ${changes.length} change(s)\n`,
    );
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

/**
 * CLI entry for `oke upgrade`.
 *
 * @param args - Args after `upgrade`
 */
export async function upgradeCli(args: readonly string[]): Promise<number> {
  let dryRun = true;
  for (const a of args) {
    if (a === "--apply" || a === "-a") dryRun = false;
    else if (a === "--help" || a === "-h") {
      console.log(`oke upgrade [--apply|-a]

Run codemods for a breaking change and print the diff.
Pass --apply to write files (default is dry-run — never writes without it).
Codemods ship with every breaking change (unified-theory §22).
`);
      return 0;
    }
  }
  return runUpgrade({ dryRun });
}

/**
 * Unified diff of one rewritten file (`Bun.diff`); empty when nothing changed.
 *
 * @param path - Project-relative path, shown as `a/<path>` and `b/<path>`
 * @param before - Original
 * @param after - Rewritten
 */
export function unifiedDiff(path: string, before: string, after: string): string {
  return diff.createPatch(before, after, {
    oldFileName: `a/${path}`,
    newFileName: `b/${path}`,
  });
}
