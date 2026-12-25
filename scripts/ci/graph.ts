/**
 * Who depends on whom, read from the files themselves: runtime imports, plus a
 * string that names another repo file (a spawned script, a worker, a data file).
 * `import type` lines are dropped: the typecheck job owns those.
 */

import { builtinModules } from "node:module";
import { dirname, join, normalize } from "node:path";

/** A repository as the planner sees it. */
export interface Tree {
  /** Tracked files, repo-relative. */
  readonly files: readonly string[];
  /** Content at the change, `undefined` when the file is gone. */
  read(path: string): string | undefined;
  /** Content before the change, `undefined` when the file is new. */
  readBase(path: string): string | undefined;
}

export const CODE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;

export interface Graph {
  /** File (or `pkg:<name>`) → the files that depend on it. */
  readonly users: ReadonlyMap<string, ReadonlySet<string>>;
  /** True when the file compiles to nothing: types only. */
  typesOnly(path: string): boolean;
}

/** `pkg:<name>` is the node for an installed package. */
export const packageNode = (name: string): string => `pkg:${name}`;

const SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", ".json", "/index.ts", "/index.tsx"];
/** A quoted path with an extension: `"../elements/clock/chaos-child.ts"`, `"documents-ar.psv"`. */
const QUOTED =
  /["'`]([\w@.[\]$/-]{1,160}\.(?:ts|tsx|mjs|js|json|psv|csv|sql|toml|md|yml|yaml|txt|html|css))["'`]/g;
const BUILTINS = new Set(builtinModules);
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

function transpilerFor(path: string) {
  return path.endsWith("x") ? transpilers.tsx : transpilers.ts;
}

function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** `okengine/<subpath>` → the source file the export names under Bun. */
function selfExports(tree: Tree): Map<string, string> {
  const out = new Map<string, string>();
  const text = tree.read("package.json");
  if (text === undefined) return out;
  const { exports = {} } = JSON.parse(text) as { exports?: Record<string, unknown> };
  for (const [subpath, value] of Object.entries(exports)) {
    const target = typeof value === "string" ? value : (value as { bun?: string } | undefined)?.bun;
    if (target) out.set(`okengine${subpath.slice(1)}`, target.replace(/^\.\//, ""));
  }
  return out;
}

/**
 * @param tree - Repository
 * @param gone - Changed files that no longer exist, so their importers still find them
 */
export function buildGraph(tree: Tree, gone: readonly string[] = []): Graph {
  const known = new Set([...tree.files, ...gone]);
  const exported = selfExports(tree);
  const users = new Map<string, Set<string>>();
  const empty = new Set<string>();

  const resolve = (base: string): string | undefined => {
    const stem = normalize(base);
    const stems = stem.endsWith(".js") ? [stem, `${stem.slice(0, -3)}.ts`] : [stem];
    for (const s of stems) {
      for (const suffix of SUFFIXES) if (known.has(s + suffix)) return s + suffix;
    }
    return undefined;
  };
  const link = (to: string | undefined, from: string) => {
    if (to === undefined || to === from) return;
    let set = users.get(to);
    if (!set) users.set(to, (set = new Set()));
    set.add(from);
  };

  for (const file of tree.files) {
    if (!CODE.test(file) || file.endsWith(".d.ts") || file.includes("node_modules/")) continue;
    const source = tree.read(file)?.replace(/^#!.*\n/, "\n");
    if (source === undefined) continue;
    let imports: readonly { path: string }[] = [];
    try {
      const transpiler = transpilerFor(file);
      imports = transpiler.scanImports(source);
      if (imports.length === 0 && transpiler.transformSync(source).trim() === "") empty.add(file);
    } catch {
      // A file Bun cannot parse (a broken fixture) still gets its quoted paths below.
    }
    for (const { path: spec } of imports) {
      if (spec.startsWith(".")) link(resolve(join(dirname(file), spec)), file);
      else if (spec === "okengine" || spec.startsWith("okengine/")) link(exported.get(spec), file);
      else if (!spec.startsWith("node:") && !spec.startsWith("bun") && !BUILTINS.has(spec)) {
        link(packageNode(packageName(spec)), file);
      }
    }
    for (const [, quoted] of source.matchAll(QUOTED)) {
      const near = normalize(join(dirname(file), quoted!));
      const target = known.has(near) ? near : known.has(quoted!) ? quoted! : undefined;
      // Root files (package.json, AGENTS.md) are inputs of the table, not of a string.
      if (target?.includes("/")) link(target, file);
    }
  }
  return { users, typesOnly: (path) => empty.has(path) };
}
