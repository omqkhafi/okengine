/**
 * What a change does to the dependencies, read from the content of
 * `package.json` and `bun.lock`, never from the file name: a script or version
 * edit is not a dependency change.
 */

import type { Tree } from "./graph.ts";

export interface DependencyChange {
  /** Packages a consumer installs: every test can be affected. */
  readonly runtime: readonly string[];
  /** Root development packages: the tests that import them run. */
  readonly dev: readonly string[];
  /** Packages of the site and the examples. */
  readonly site: readonly string[];
  /** Files that could not be compared. */
  readonly unreadable: readonly string[];
}

type Manifest = Record<string, unknown>;

const RUNTIME_FIELDS = [
  "dependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "optionalDependencies",
  "engines",
  "overrides",
  "resolutions",
  "trustedDependencies",
];
const DEV_FIELDS = ["devDependencies"];
/** Workspaces whose dependencies never reach a published package. */
const UNPUBLISHED = /^(?:site|examples\/[^/]+)$/;
const MANIFEST = /^(?:(site|examples\/[^/]+|packages\/[^/]+)\/)?package\.json$/;

/** Names whose entry differs between two dependency maps, or `[field]` for a scalar. */
function moved(before: Manifest, after: Manifest, field: string): string[] {
  const a = before[field];
  const b = after[field];
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  const isMap = (value: unknown) =>
    value === undefined || (typeof value === "object" && value !== null && !Array.isArray(value));
  if (!isMap(a) || !isMap(b)) return [field];
  const left = (a ?? {}) as Manifest;
  const right = (b ?? {}) as Manifest;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (name) => JSON.stringify(left[name]) !== JSON.stringify(right[name]),
  );
}

interface LockEntry {
  readonly value: string;
  readonly needs: readonly string[];
}

function readLock(text: string): Map<string, LockEntry> {
  const { packages = {} } = Bun.JSONC.parse(text) as { packages?: Record<string, unknown[]> };
  return new Map(
    Object.entries(packages).map(([key, value]) => {
      const meta = (value.find((part) => typeof part === "object" && part !== null) ??
        {}) as Record<string, Record<string, string> | undefined>;
      const needs = Object.keys({
        ...meta.dependencies,
        ...meta.optionalDependencies,
        ...meta.peerDependencies,
      });
      return [key, { value: JSON.stringify(value), needs }];
    }),
  );
}

/** `parent/@scope/name` → `@scope/name`. */
function nameOf(key: string): string {
  const parts = key.split("/");
  const last = parts.at(-1)!;
  return parts.at(-2)?.startsWith("@") ? `${parts.at(-2)}/${last}` : last;
}

/** The entry `name` resolves to from `from`: the nested copy first, then up to the root. */
function resolveEntry(lock: Map<string, LockEntry>, from: string, name: string): string | null {
  let at = from;
  for (;;) {
    const key = at ? `${at}/${name}` : name;
    if (lock.has(key)) return key;
    if (!at) return null;
    at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
  }
}

/** Every lock entry `names` pull in, themselves included. */
function closure(lock: Map<string, LockEntry>, names: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = names.flatMap((name) => resolveEntry(lock, "", name) ?? []);
  for (const key of queue) {
    if (seen.has(key)) continue;
    seen.add(key);
    for (const need of lock.get(key)!.needs) {
      const next = resolveEntry(lock, key, need);
      if (next) queue.push(next);
    }
  }
  return seen;
}

/**
 * @param tree - Repository
 * @param changed - Changed files
 */
export function dependencyChange(tree: Tree, changed: readonly string[]): DependencyChange {
  const runtime = new Set<string>();
  const dev = new Set<string>();
  const site = new Set<string>();
  const unreadable: string[] = [];

  for (const file of changed) {
    const match = MANIFEST.exec(file);
    if (!match) continue;
    const before = tree.readBase(file);
    const after = tree.read(file);
    const workspace = match[1] ?? "";
    try {
      const a = JSON.parse(before ?? "{}") as Manifest;
      const b = JSON.parse(after ?? "{}") as Manifest;
      if (UNPUBLISHED.test(workspace)) {
        for (const field of [...RUNTIME_FIELDS, ...DEV_FIELDS]) {
          for (const name of moved(a, b, field)) site.add(name);
        }
        continue;
      }
      for (const field of RUNTIME_FIELDS) {
        for (const name of moved(a, b, field)) runtime.add(name);
      }
      for (const field of DEV_FIELDS) for (const name of moved(a, b, field)) dev.add(name);
    } catch {
      unreadable.push(file);
    }
  }

  if (changed.includes("bun.lock")) {
    try {
      lockChange(tree, runtime, dev, site);
    } catch {
      unreadable.push("bun.lock");
    }
  }
  for (const name of runtime) dev.delete(name);
  return { runtime: [...runtime], dev: [...dev], site: [...site], unreadable };
}

/** Sorts each package that moved in `bun.lock` by who pulls it in. */
function lockChange(tree: Tree, runtime: Set<string>, dev: Set<string>, site: Set<string>): void {
  const before = tree.readBase("bun.lock");
  const after = tree.read("bun.lock");
  if (before === undefined || after === undefined) throw new Error("bun.lock has no other side");
  const locks = [readLock(before), readLock(after)];
  const [a, b] = locks as [Map<string, LockEntry>, Map<string, LockEntry>];
  const keys = [...new Set([...a.keys(), ...b.keys()])].filter(
    (key) => a.get(key)?.value !== b.get(key)?.value,
  );
  if (keys.length === 0) return;

  const manifests = (paths: readonly string[], fields: readonly string[]) =>
    paths.flatMap((path) => {
      const manifest = JSON.parse(tree.read(path) ?? "{}") as Record<string, object | undefined>;
      return fields.flatMap((field) => Object.keys(manifest[field] ?? {}));
    });
  const paths = tree.files.filter((file) => MANIFEST.test(file) && !file.includes("templates/"));
  const unpublished = paths.filter((path) =>
    UNPUBLISHED.test(path.replace(/\/?package\.json$/, "")),
  );
  const published = paths.filter((path) => !unpublished.includes(path));
  const shipped = manifests(published, [
    "dependencies",
    "peerDependencies",
    "optionalDependencies",
  ]);
  const tooling = manifests(published, DEV_FIELDS);
  const others = manifests(unpublished, ["dependencies", "devDependencies"]);

  const reaches = (name: string, key: string) =>
    locks.some((lock) => closure(lock, [name]).has(key));
  for (const key of keys) {
    const name = nameOf(key);
    if (shipped.some((root) => reaches(root, key))) {
      runtime.add(name);
      continue;
    }
    const devRoots = tooling.filter((root) => reaches(root, key));
    for (const root of devRoots) dev.add(root);
    const siteRoots = others.filter((root) => reaches(root, key));
    for (const root of siteRoots) site.add(root);
    if (devRoots.length === 0 && siteRoots.length === 0) dev.add(name);
  }
}
