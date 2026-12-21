/**
 * Reads the hot-path table out of PERF.md and matches changed files to it.
 */

/** One approved hot path. */
export interface HotPath {
  /** Repo-relative files; a trailing `/` matches a directory. */
  readonly files: readonly string[];
  /** Function, for the report. */
  readonly fn: string;
  /** Bench file to run (repo-relative), from the Bench cell. */
  readonly benchFile: string;
  /** Full Bench cell command, for the report. */
  readonly benchCommand: string;
  /** Platform baseline named in the table, for the report. */
  readonly baseline: string;
}

const backticks = (cell: string): string[] =>
  [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);

/**
 * Parse the `## Hot paths` table. Rows without a bench command are skipped.
 *
 * @param markdown - PERF.md text
 */
export function parseHotPaths(markdown: string): HotPath[] {
  const start = markdown.search(/^## Hot paths\s*$/m);
  if (start === -1) return [];
  const rest = markdown.slice(start).split("\n").slice(1);
  const rows: HotPath[] = [];
  let inTable = false;
  for (const line of rest) {
    if (/^#{1,6}\s/.test(line)) break;
    if (!line.trim().startsWith("|")) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length < 5 || /^-+$/.test(cells[0]!) || cells[0] === "Files") continue;
    const files = backticks(cells[0]!);
    const benchCommand = backticks(cells[3]!)[0];
    const benchFile = benchCommand?.split(/\s+/).find((token) => /\.bench\.ts$/.test(token));
    if (files.length === 0 || !benchCommand || !benchFile) continue;
    rows.push({
      files,
      fn: backticks(cells[1]!)[0] ?? cells[1]!,
      benchFile,
      benchCommand,
      baseline: backticks(cells[4]!)[0] ?? cells[4]!,
    });
  }
  return rows;
}

/**
 * Hot paths a change touches, with the files that matched.
 *
 * @param hotPaths - Parsed table
 * @param changed - Repo-relative changed files
 */
export function touchedHotPaths(
  hotPaths: readonly HotPath[],
  changed: readonly string[],
): { readonly hotPath: HotPath; readonly matched: string[] }[] {
  const out: { hotPath: HotPath; matched: string[] }[] = [];
  for (const hotPath of hotPaths) {
    const matched = changed.filter((file) =>
      hotPath.files.some((entry) =>
        entry.endsWith("/") ? file.startsWith(entry) : file === entry,
      ),
    );
    if (matched.length > 0) out.push({ hotPath, matched });
  }
  return out;
}
