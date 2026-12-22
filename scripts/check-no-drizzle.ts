#!/usr/bin/env bun
/**
 * OKModel replaced Drizzle: fail when a reference comes back.
 *
 * Scans the tracked and untracked (not ignored) files under `src`, `packages`,
 * `examples`, `site`, plus `README.md`, for `drizzle` in any case, in the path
 * or the text. Every `package.json` in the repository is also checked for
 * `drizzle-orm` / `drizzle-kit`. `changelog.md` is history and is not scanned.
 *
 * Usage:
 *   bun scripts/check-no-drizzle.ts
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/**
 * The table-map store and its tests. PR 8 (search on OKModel) deletes them,
 * empties this list and drops the root `drizzle-orm` devDependency. The list
 * only shrinks: a path that is gone, or no longer names Drizzle, fails the
 * check. Never add a file here.
 */
export const TABLE_MAP_FILES: readonly string[] = [
  "src/elements/store/declare.ts",
  "src/elements/store/prepare-row.test.ts",
  "src/elements/store/schema-decl.test.ts",
  "src/elements/store/schema-decl.ts",
  "src/elements/store/sql-condition.test.ts",
  "src/elements/store/sql-condition.ts",
  "src/elements/store/sql-errors.test.ts",
  "src/elements/store/sql-session.test.ts",
  "src/elements/store/sql-session.ts",
  "src/elements/store/table.ts",
];

/** Tests that name the packages to assert a generated app does not have them. */
export const ABSENCE_GUARDS: readonly string[] = [
  "packages/create-oke/src/cli.test.ts",
  "packages/create-oke/src/local-okengine.test.ts",
];

const SCANNED_ROOTS = ["src/", "packages/", "examples/", "site/"];

/**
 * Violations for a set of repository files, one message per line.
 *
 * @param files - Repository-relative paths
 * @param read - File text, or `undefined` when the path does not exist
 * @param tableMapFiles - Table-map exceptions
 * @param absenceGuards - Guard-test exceptions
 */
export function findDrizzle(
  files: readonly string[],
  read: (path: string) => string | undefined,
  tableMapFiles: readonly string[] = TABLE_MAP_FILES,
  absenceGuards: readonly string[] = ABSENCE_GUARDS,
): string[] {
  const out: string[] = [];
  const exceptions = new Set([...tableMapFiles, ...absenceGuards]);
  for (const path of exceptions) {
    const text = read(path);
    if (text === undefined) out.push(`${path}: listed as an exception but does not exist`);
    else if (!/drizzle/i.test(text)) {
      out.push(`${path}: listed as an exception but no longer names Drizzle`);
    }
  }
  for (const path of files) {
    if (exceptions.has(path)) continue;
    const scanned = path === "README.md" || SCANNED_ROOTS.some((r) => path.startsWith(r));
    const manifest = path === "package.json" || path.endsWith("/package.json");
    if (!scanned && !manifest) continue;
    const text = read(path);
    if (text === undefined) continue;
    if (!scanned) {
      // The table-map store's tests still need the ORM from the root manifest.
      const ormAllowed = path === "package.json" && tableMapFiles.length > 0;
      const banned = ormAllowed ? /drizzle-kit/i : /drizzle-(orm|kit)/i;
      const hit = banned.exec(text);
      if (hit) out.push(`${path}: names ${hit[0]}`);
      continue;
    }
    if (/drizzle/i.test(path)) out.push(`${path}: file path names Drizzle`);
    text.split("\n").forEach((line, i) => {
      if (/drizzle/i.test(line)) out.push(`${path}:${i + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  return out;
}

if (import.meta.main) {
  const git = Bun.spawnSync(["git", "ls-files", "-z", "-co", "--exclude-standard"], { cwd: ROOT });
  if (git.exitCode !== 0) {
    console.error(`check-no-drizzle: git ls-files failed: ${git.stderr.toString()}`);
    process.exit(1);
  }
  const violations = findDrizzle(git.stdout.toString().split("\0").filter(Boolean), (path) => {
    const full = join(ROOT, path);
    return existsSync(full) ? readFileSync(full, "utf8") : undefined;
  });
  if (violations.length > 0) {
    console.error(`Drizzle references (OKModel replaced it):\n${violations.join("\n")}`);
    process.exit(1);
  }
  console.log("check-no-drizzle: ok");
}
