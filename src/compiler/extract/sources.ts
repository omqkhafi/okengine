/**
 * Finding and reading project source files.
 *
 * @module
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { UnresolvedImport } from "../fx-index.ts";
import { isSkippedExtractSource, toPosixPath } from "../flow-path.ts";
import type { SourceFile } from "./types.ts";

export async function readSources(rootDir: string, pattern: string): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  if (pattern === "**/*.{ts,tsx}") {
    await walkSources(rootDir, rootDir, files);
  } else {
    // Bun.Glob (global) — bare `import … from "bun"` is rejected by JSR.
    const glob = new Bun.Glob(pattern);
    for await (const path of glob.scan({ cwd: rootDir, onlyFiles: true })) {
      if (isSkippedExtractSource(path)) continue;
      const abs = join(rootDir, path);
      files.push({
        path: toPosixPath(path),
        source: await Bun.file(abs).text(),
      });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

/**
 * Walk an app tree without entering `node_modules` or directory symlinks.
 *
 * A template's `node_modules/okengine` link points back at this repo, which
 * contains the template again. Globbing through that link never terminates.
 */
async function walkSources(rootDir: string, dir: string, files: SourceFile[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.isSymbolicLink()) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkSources(rootDir, abs, files);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    const rel = toPosixPath(abs.slice(rootDir.length + 1));
    if (isSkippedExtractSource(rel)) continue;
    files.push({ path: rel, source: await Bun.file(abs).text() });
  }
}

/**
 * One warning for an import the compiler followed and could not place: the
 * names behind it are unknown, so a contract that needs them stays `"…"`.
 *
 * @param found - Importing file and what the resolver tried
 */
export function warnUnresolvedImport(found: UnresolvedImport): void {
  const { file, resolution } = found;
  const where = resolution.tried.length > 0 ? ` Looked for: ${resolution.tried.join(", ")}.` : "";
  const why = resolution.alias
    ? `matches tsconfig \`paths\` "${resolution.alias.pattern}" → ${resolution.alias.written.map((t) => `"${t}"`).join(", ")}, but no source file is there`
    : /^[@~]\//.test(resolution.spec)
      ? "looks like a tsconfig alias, but no `paths` entry matches it (is there a tsconfig.json with `paths` next to your app?)"
      : "names no source file";
  console.warn(
    `[oke extract] warn: OKE1905 ${file}: import "${resolution.spec}" ${why}.${where} Whatever is read through it (a \`shapes\` contract, a helper that takes \`fx\`) is not followed and stays "…". Fix the path, or the \`paths\` entry in tsconfig.json.`,
  );
}
