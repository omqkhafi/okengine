/**
 * The one place the compiler turns an import specifier into a source file.
 *
 * Extract, effect inference and the `validators(app)` reader all follow
 * imports through the Fx index, and the Fx index asks this module. It reads
 * the app's `tsconfig.json` the way TypeScript does for `baseUrl` and `paths`,
 * including `extends` (relative files and packages) and JSONC (comments and
 * trailing commas), and matches a specifier against the sources extract read.
 * It never touches the filesystem after the tsconfig chain is read.
 *
 * Resolution order for a specifier, as `moduleResolution: "bundler"` does it:
 *
 * 1. `./x`, `../x`: relative to the importing file.
 * 2. `paths`: the longest matching pattern (an exact pattern first), its
 *    targets in order. Targets are relative to `baseUrl`, else to the tsconfig
 *    that declares `paths`.
 * 3. `baseUrl`: the specifier as a path under it.
 * 4. Anything else is a package (or an asset): not an app source, not an error.
 *
 * A specifier that a `paths` pattern claims, a relative one, or one that can
 * only be an alias (`@/x`, `~/x`), and that names no source file is `unresolved`, so the caller can say so instead of
 * leaving a contract as `"…"` without a word.
 */
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from "node:path";

/** One `paths` entry: a pattern and its targets, as app-root-relative POSIX paths. */
export interface PathAlias {
  /** The key as written (`@/*`). */
  readonly pattern: string;
  /** The targets as written (`./src/*`), for a message. */
  readonly written: readonly string[];
  /** The same targets, relative to the app root (`src/*`); `undefined` when outside the root. */
  readonly targets: readonly (string | undefined)[];
}

/** What the compiler reads from the app's tsconfig chain. */
export interface TsconfigResolution {
  /** `compilerOptions.baseUrl`, relative to the app root (`""` is the root); `undefined` when unset or outside the root. */
  readonly baseUrl?: string;
  readonly paths: readonly PathAlias[];
  /** Files read, nearest first (app-root-relative when inside the root). */
  readonly files: readonly string[];
  /** Why part of the chain could not be read: an unreadable file, bad JSON, an `extends` that is not there. */
  readonly problems: readonly string[];
}

/** An empty configuration: relative imports only. */
export const NO_TSCONFIG: TsconfigResolution = { paths: [], files: [], problems: [] };

/** What a specifier came to. */
export type ModuleResolution =
  | { readonly kind: "file"; readonly file: string }
  /** A package, or a file that is not an app source (`./logo.svg`): nothing to follow. */
  | { readonly kind: "external" }
  | {
      readonly kind: "unresolved";
      readonly spec: string;
      /**
       * The `paths` pattern that claimed the specifier. Absent for a relative import
       * and for an alias-looking one (`@/…`, `~/…`) that no entry claims.
       */
      readonly alias?: PathAlias;
      /** The places looked at, app-root-relative, for the message. */
      readonly tried: readonly string[];
    };

/** Maps a specifier, as written in one file, to a source file. */
export interface ModuleResolver {
  /**
   * @param fromFile - Importing file, app-root-relative
   * @param spec - The specifier as written
   */
  resolve(fromFile: string, spec: string): ModuleResolution;
}

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;
const JS_TO_TS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
/** Extensions of a file this compiler reads as source (or a spelling of one). */
const SOURCE_LIKE = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * Parse JSON with comments and trailing commas, as `tsconfig.json` allows.
 *
 * @param text - File text
 * @throws SyntaxError when the text is not JSONC
 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // A comma before `}` or `]` (outside strings: strings were copied whole above).
  const cleaned = out.replace(
    /("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g,
    (_m, str: string | undefined, tail: string) => (str !== undefined ? str : tail),
  );
  return JSON.parse(cleaned.replace(/^\uFEFF/, ""));
}

interface RawOptions {
  /** Absolute. */
  baseUrl?: string;
  paths?: Record<string, string[]>;
  /** Absolute directory of the config that declared `paths`. */
  pathsBase?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `extends` names a package or a path; returns the file it means. */
async function findExtended(fromDir: string, spec: string): Promise<string | undefined> {
  const attempts = (base: string): string[] => [base, `${base}.json`, join(base, "tsconfig.json")];
  const isFile = async (path: string): Promise<boolean> => {
    const file = Bun.file(path);
    return (await file.exists()) && (await file.stat()).isFile();
  };
  if (spec.startsWith(".") || isAbsolute(spec)) {
    for (const path of attempts(resolvePath(fromDir, spec))) if (await isFile(path)) return path;
    return undefined;
  }
  for (let dir = fromDir; ; dir = dirname(dir)) {
    for (const path of attempts(join(dir, "node_modules", spec)))
      if (await isFile(path)) return path;
    if (dirname(dir) === dir) return undefined;
  }
}

async function loadChain(
  file: string,
  seen: Set<string>,
  files: string[],
  problems: string[],
): Promise<RawOptions> {
  if (seen.has(file)) {
    problems.push(`${file}: "extends" loops back to a config already read`);
    return {};
  }
  seen.add(file);
  let parsed: unknown;
  try {
    parsed = parseJsonc(await Bun.file(file).text());
  } catch (error) {
    problems.push(
      `${file}: not readable as JSON (${error instanceof Error ? error.message : String(error)})`,
    );
    return {};
  }
  files.push(file);
  if (!isRecord(parsed)) return {};
  const dir = dirname(file);

  let merged: RawOptions = {};
  const ext = parsed["extends"];
  const parents = typeof ext === "string" ? [ext] : Array.isArray(ext) ? ext : [];
  for (const parent of parents) {
    if (typeof parent !== "string") continue;
    const found = await findExtended(dir, parent);
    if (found === undefined) {
      problems.push(`${file}: "extends": "${parent}" is not a file`);
      continue;
    }
    // Later entries of an `extends` array win over earlier ones.
    merged = { ...merged, ...(await loadChain(found, seen, files, problems)) };
  }

  const options = parsed["compilerOptions"];
  if (isRecord(options)) {
    const baseUrl = options["baseUrl"];
    if (typeof baseUrl === "string") merged = { ...merged, baseUrl: resolvePath(dir, baseUrl) };
    const paths = options["paths"];
    if (isRecord(paths)) {
      const next: Record<string, string[]> = {};
      for (const [pattern, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets)) continue;
        const list = targets.filter((item): item is string => typeof item === "string");
        if (list.length > 0) next[pattern] = list;
      }
      // `paths` is replaced as a whole, never merged with the one it extends.
      merged = { ...merged, paths: next, pathsBase: dir };
    }
  }
  return merged;
}

/** A path inside `rootDir` as a POSIX path relative to it, else `undefined`. */
function inRoot(rootDir: string, abs: string): string | undefined {
  const rel = relative(rootDir, abs).replaceAll("\\", "/");
  if (rel === "") return "";
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? undefined : rel;
}

/**
 * Read `baseUrl` and `paths` for the app at `rootDir`: `tsconfig.json`, else
 * `jsconfig.json`, with every `extends` followed.
 *
 * Nothing here throws: what cannot be read lands in `problems`, and the
 * compiler reports it once.
 *
 * @param rootDir - App root
 */
export async function readTsconfig(rootDir: string): Promise<TsconfigResolution> {
  const root = resolvePath(rootDir);
  let entry: string | undefined;
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    if (await Bun.file(join(root, name)).exists()) {
      entry = join(root, name);
      break;
    }
  }
  if (entry === undefined) return NO_TSCONFIG;

  const files: string[] = [];
  const problems: string[] = [];
  const raw = await loadChain(entry, new Set(), files, problems);
  const shown = (abs: string): string => inRoot(root, abs) ?? abs;

  const baseAbs = raw.baseUrl;
  const baseUrl = baseAbs === undefined ? undefined : inRoot(root, baseAbs);
  const paths: PathAlias[] = [];
  const pathsRoot = baseAbs ?? raw.pathsBase ?? root;
  for (const [pattern, written] of Object.entries(raw.paths ?? {})) {
    paths.push({
      pattern,
      written,
      targets: written.map((target) => inRoot(root, resolvePath(pathsRoot, target))),
    });
  }
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    paths,
    files: files.map(shown),
    problems: problems.map((problem) => {
      const colon = problem.indexOf(": ");
      return colon > 0 ? `${shown(problem.slice(0, colon))}${problem.slice(colon)}` : problem;
    }),
  };
}

/** POSIX normalize; `undefined` when the path climbs out of the root. */
function normalize(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.replaceAll("\\", "/").split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

function extensionOf(spec: string): string {
  const base = spec.slice(spec.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
}

/**
 * The source file a path names: the path itself, a `.js` spelling of a
 * `.ts` file, the path plus an extension, or its `index` file.
 */
function matchFile(path: string, known: ReadonlySet<string>): string | undefined {
  if (known.has(path)) return path;
  const ext = extensionOf(path);
  const swaps = JS_TO_TS[ext];
  const stem = path.replace(SOURCE_EXT, "");
  const candidates: string[] = [];
  if (swaps) for (const swap of swaps) candidates.push(`${path.slice(0, -ext.length)}${swap}`);
  candidates.push(stem, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  candidates.push(`${stem}/index.ts`, `${stem}/index.tsx`);
  for (const candidate of candidates) if (known.has(candidate)) return candidate;
  return undefined;
}

/** The pattern TypeScript picks: an exact key, else the star pattern with the longest prefix. */
function bestAlias(
  paths: readonly PathAlias[],
  spec: string,
): { alias: PathAlias; mid: string | undefined } | undefined {
  const exact = paths.find((alias) => alias.pattern === spec);
  if (exact) return { alias: exact, mid: undefined };
  let best: { alias: PathAlias; mid: string; length: number } | undefined;
  for (const alias of paths) {
    const star = alias.pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = alias.pattern.slice(0, star);
    const suffix = alias.pattern.slice(star + 1);
    if (spec.length < prefix.length + suffix.length) continue;
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
    if (best === undefined || prefix.length > best.length) {
      best = {
        alias,
        mid: spec.slice(prefix.length, spec.length - suffix.length),
        length: prefix.length,
      };
    }
  }
  return best === undefined ? undefined : { alias: best.alias, mid: best.mid };
}

/**
 * Build the resolver for the sources extract read.
 *
 * @param known - App-root-relative POSIX paths of the sources
 * @param config - `baseUrl` / `paths`, from {@link readTsconfig}
 */
export function createModuleResolver(
  known: ReadonlySet<string>,
  config: TsconfigResolution = NO_TSCONFIG,
): ModuleResolver {
  return {
    resolve(fromFile, spec) {
      if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
        const slash = fromFile.lastIndexOf("/");
        const dir = slash < 0 ? "" : fromFile.slice(0, slash);
        const target = normalize(dir.length > 0 ? `${dir}/${spec}` : spec);
        const hit = target === undefined ? undefined : matchFile(target, known);
        if (hit !== undefined) return { kind: "file", file: hit };
        const ext = extensionOf(spec);
        if (ext !== "" && !SOURCE_LIKE.has(ext)) return { kind: "external" };
        return { kind: "unresolved", spec, tried: target === undefined ? [] : [target] };
      }
      if (spec.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(spec)) return { kind: "external" };

      const claimed = bestAlias(config.paths, spec);
      const tried: string[] = [];
      if (claimed) {
        for (const target of claimed.alias.targets) {
          if (target === undefined) continue;
          const path = normalize(
            claimed.mid === undefined ? target : target.replace("*", claimed.mid),
          );
          if (path === undefined) continue;
          tried.push(path);
          const hit = matchFile(path, known);
          if (hit !== undefined) return { kind: "file", file: hit };
        }
      }
      if (config.baseUrl !== undefined) {
        const path = normalize(config.baseUrl.length > 0 ? `${config.baseUrl}/${spec}` : spec);
        const hit = path === undefined ? undefined : matchFile(path, known);
        if (hit !== undefined) return { kind: "file", file: hit };
      }
      // `"*": ["types/*"]` claims every package name; a miss there is a package, not a typo.
      if (claimed && !claimed.alias.pattern.startsWith("*")) {
        const ext = extensionOf(spec);
        if (ext !== "" && !SOURCE_LIKE.has(ext)) return { kind: "external" };
        return { kind: "unresolved", spec, alias: claimed.alias, tried };
      }
      // `@/x` and `~/x` cannot be a package name (a scope needs a name after `@`):
      // the app means an alias, and none of its tsconfig entries claims it.
      if (/^[@~]\//.test(spec)) {
        const ext = extensionOf(spec);
        if (ext !== "" && !SOURCE_LIKE.has(ext)) return { kind: "external" };
        return { kind: "unresolved", spec, tried };
      }
      return { kind: "external" };
    },
  };
}
