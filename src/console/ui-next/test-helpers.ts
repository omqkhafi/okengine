/**
 * Walks the value imports of the Console UI and of its Vite config, for the
 * tests that keep server code out of both.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const UI_ROOT = import.meta.dir;
const REPO_ROOT = resolve(UI_ROOT, "../../..");

/** The aliases of `vite.config.ts`. */
const ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["@/", join(UI_ROOT, "src/")],
  ["@console/password-policy", resolve(UI_ROOT, "../password-policy.ts")],
];

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** What an entry file reaches. Every path is relative to the repository. */
export interface ValueImports {
  /** Source file → the import chain from the entry to it. */
  readonly files: ReadonlyMap<string, readonly string[]>;
  /** Chains that end in a runtime module: `node:*`, a bare builtin, `bun`, `bun:*`. */
  readonly runtimeModules: readonly (readonly string[])[];
}

function sourceFile(spec: string, from: string): string | undefined {
  const [path = ""] = spec.split("?");
  const alias = ALIASES.find(([prefix]) => path.startsWith(prefix));
  const base = alias
    ? alias[1] + path.slice(alias[0].length)
    : path.startsWith(".")
      ? resolve(dirname(from), path)
      : undefined;
  if (base === undefined) return undefined;
  const found = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((suffix) => base + suffix)
    .find((file) => existsSync(file) && statSync(file).isFile());
  if (found === undefined) throw new Error(`${from} imports ${spec}, which is no file`);
  return found;
}

/**
 * Follow the value imports of a file through the repository, `import()` included.
 * Types are erased first, and packages are not entered.
 *
 * @param entry - File relative to `src/console/ui-next`
 */
export function valueImports(entry: string): ValueImports {
  const name = (file: string) => relative(REPO_ROOT, file);
  const start = join(UI_ROOT, entry);
  const files = new Map([[name(start), [name(start)] as readonly string[]]]);
  const runtimeModules: (readonly string[])[] = [];
  const queue = [start];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (!/\.tsx?$/.test(file)) continue;
    const chain = files.get(name(file))!;
    const transpiler = file.endsWith("x") ? transpilers.tsx : transpilers.ts;
    for (const { path: spec } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      if (isBuiltin(spec) || spec === "bun" || spec.startsWith("bun:")) {
        runtimeModules.push([...chain, spec]);
        continue;
      }
      const target = sourceFile(spec, file);
      if (target === undefined || files.has(name(target))) continue;
      files.set(name(target), [...chain, name(target)]);
      queue.push(target);
    }
  }
  return { files, runtimeModules };
}
