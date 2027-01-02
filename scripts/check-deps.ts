#!/usr/bin/env bun
/**
 * Fails when code imports a package that `package.json` does not declare.
 *
 * Two checks, both cheap (no install, no network):
 *
 * 1. Source imports. Every bare import in the repo's TypeScript (type-only
 *    imports excluded) names a package declared in `dependencies`,
 *    `optionalDependencies`, `peerDependencies` or `devDependencies`. Code that
 *    ships in the tarball (`src/`, outside tests and the bundled Console SPA)
 *    must not rely on a `devDependency`, nor on an optional peer that is not in
 *    {@link OPT_IN_PEERS}: `bun add okengine` does not install one.
 * 2. OKModel adapters. Each `okmodel/<subpath>` that `src/` imports resolves
 *    to files inside the installed package. Those files import the driver
 *    (`postgres`, `pg`, `@electric-sql/pglite`, ...). The driver is an optional
 *    peer of `okmodel`, so `bun install` does not add it: this repo must
 *    declare it, or removing it breaks the Postgres suites only in CI. The same
 *    {@link OPT_IN_PEERS} rule applies to it.
 *
 * Usage:
 *   bun scripts/check-deps.ts
 */

import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");

export interface Manifest {
  readonly name?: string;
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
  readonly devDependencies?: Record<string, string>;
}

export interface Finding {
  readonly file: string;
  readonly pkg: string;
  readonly reason: string;
}

/**
 * Optional peers a user opts into: the code behind each one runs only when the
 * app picks that feature or driver, and says what to install when it is absent.
 * A package a default app needs belongs in `dependencies`, not here.
 */
export const OPT_IN_PEERS: ReadonlySet<string> = new Set([
  "@aws-sdk/client-kms", // KMS unseal
  "@aws-sdk/client-secrets-manager", // managed vault provider
  "@azure/identity", // managed vault provider
  "@azure/keyvault-secrets", // managed vault provider
  "@duckdb/node-api", // runs queries; the starters declare it
  "@electric-sql/pglite", // `pglite` driver (tests)
  "@electric-sql/pglite-pgvector", // `pglite` driver (tests)
  "@google-cloud/secret-manager", // managed vault provider
  "@neondatabase/serverless", // serverless Postgres transport
  "ajv", // Manifest validation
  "ajv-formats", // Manifest validation
  "pg", // `pg` transport
  "react", // `okengine/client-react`
  "zod", // Zod schemas
]);

/** How a package is declared. */
export type Declared = "runtime" | "optional-peer" | "dev";

const NOT_INSTALLED =
  "an optional peer that `bun add okengine` does not install (move it to dependencies, or list it in OPT_IN_PEERS)";

const transpiler = new Bun.Transpiler({ loader: "ts" });
const tsxTranspiler = new Bun.Transpiler({ loader: "tsx" });

/** Package name of a bare specifier (`@scope/name/sub` → `@scope/name`), or undefined when not a package. */
export function packageOf(specifier: string): string | undefined {
  if (/^(?:\.|\/|node:|bun:|data:|https?:|file:|#)/.test(specifier)) return undefined;
  if (specifier === "bun" || builtinModules.includes(specifier.split("/")[0]!)) return undefined;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** Bare packages a module imports at runtime (type-only imports are erased by the scan). */
export function importedPackages(
  source: string,
  tsx = false,
  aliases: readonly string[] = [],
): string[] {
  const found = new Set<string>();
  const scan = tsx ? tsxTranspiler : transpiler;
  for (const imp of scan.scanImports(source.replace(/^#!.*/, ""))) {
    if (isAlias(imp.path, aliases)) continue;
    const pkg = packageOf(imp.path);
    if (pkg !== undefined) found.add(pkg);
  }
  return [...found];
}

/** Path-alias prefixes from every tsconfig (`@/*`, `@console/*`, ...): not packages. */
export function aliasPrefixes(root: string): string[] {
  const out = new Set<string>();
  const files = ["tsconfig.json"];
  for (const dir of ["src", "packages", "scripts", "tests"]) {
    if (!existsSync(join(root, dir))) continue;
    for (const f of new Bun.Glob("**/tsconfig*.json").scanSync({ cwd: join(root, dir) })) {
      if (!f.includes("node_modules")) files.push(`${dir}/${f}`);
    }
  }
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    try {
      const paths = (
        Bun.JSONC.parse(text) as { compilerOptions?: { paths?: Record<string, unknown> } }
      ).compilerOptions?.paths;
      for (const key of Object.keys(paths ?? {})) out.add(key.replace(/\*$/, ""));
    } catch {
      // A tsconfig this script cannot parse is typecheck's job.
    }
  }
  return [...out];
}

/** Which package.json section each package name is declared in. */
export function declared(...manifests: readonly Manifest[]): Map<string, Declared> {
  const out = new Map<string, Declared>();
  for (const m of manifests) {
    for (const name of Object.keys(m.peerDependencies ?? {})) {
      out.set(
        name,
        m.peerDependenciesMeta?.[name]?.optional === true ? "optional-peer" : "runtime",
      );
    }
    for (const section of ["dependencies", "optionalDependencies"] as const) {
      for (const name of Object.keys(m[section] ?? {})) out.set(name, "runtime");
    }
  }
  for (const m of manifests) {
    for (const name of Object.keys(m.devDependencies ?? {})) {
      if (!out.has(name)) out.set(name, "dev");
    }
  }
  return out;
}

const TEST_FILE =
  /\.(?:test|spec|bench|live\.test|integration\.test)\.tsx?$|(?:^|\/)(?:test|tests|fixtures)\//;
/** Bundled into the Console SPA at build time, so devDependencies are correct there. */
const BUNDLED = /^src\/console\/ui-next\//;
const SKIPPED = /(?:^|\/)(?:node_modules|dist|templates|\.next)\/|^(?:examples|site|tests|docs)\//;

/** `@/x` for alias `@/`, or `~lib` for an exact alias key. */
function isAlias(specifier: string, aliases: readonly string[]): boolean {
  return aliases.some((a) => (a.endsWith("/") ? specifier.startsWith(a) : specifier === a));
}

/** Findings for one file's imports against the declared packages. */
export function checkFile(
  file: string,
  source: string,
  decl: ReadonlyMap<string, Declared>,
  selfName: string,
  aliases: readonly string[] = [],
): Finding[] {
  const findings: Finding[] = [];
  const shipped = file.startsWith("src/") && !TEST_FILE.test(file) && !BUNDLED.test(file);
  for (const pkg of importedPackages(source, file.endsWith(".tsx"), aliases)) {
    if (pkg === selfName) continue;
    const where = decl.get(pkg);
    if (where === undefined) {
      findings.push({ file, pkg, reason: "not declared in package.json" });
    } else if (where === "dev" && shipped) {
      findings.push({
        file,
        pkg,
        reason:
          "shipped code imports a devDependency (move it to dependencies or peerDependencies)",
      });
    } else if (where === "optional-peer" && shipped && !OPT_IN_PEERS.has(pkg)) {
      findings.push({ file, pkg, reason: `shipped code imports ${NOT_INSTALLED}` });
    }
  }
  return findings;
}

/** Subpath `okmodel/<x>` → the file the installed package's `exports` points at. */
function resolveExport(pkgDir: string, subpath: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
    exports?: Record<string, unknown>;
  };
  const entry = manifest.exports?.[subpath === "" ? "." : `./${subpath}`];
  const pick = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const cond of ["import", "default", "bun", "node"]) {
        const hit = pick(record[cond]);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };
  const rel = pick(entry);
  return rel === undefined ? undefined : resolve(pkgDir, rel);
}

/** Bare packages reachable from `entry` through the package's own relative imports. */
function packagesBehind(entry: string): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file) || !/\.[cm]?js$/.test(file) || !existsSync(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const imp of new Bun.Transpiler({ loader: "js" }).scanImports(source)) {
      if (imp.path.startsWith(".")) walk(resolve(dirname(file), imp.path));
      else {
        const pkg = packageOf(imp.path);
        if (pkg !== undefined) out.add(pkg);
      }
    }
  };
  walk(entry);
  return out;
}

/** Adapter drivers that `src/` reaches through `<pkg>/<subpath>` imports but nothing declares. */
export function checkAdapters(
  root: string,
  sources: ReadonlyMap<string, string>,
  decl: ReadonlyMap<string, Declared>,
): Finding[] {
  const findings: Finding[] = [];
  const reported = new Set<string>();
  for (const [file, source] of sources) {
    if (!file.startsWith("src/") || TEST_FILE.test(file) || BUNDLED.test(file)) continue;
    for (const imp of (file.endsWith(".tsx") ? tsxTranspiler : transpiler).scanImports(
      source.replace(/^#!.*/, ""),
    )) {
      const pkg = packageOf(imp.path);
      if (pkg === undefined || imp.path === pkg) continue;
      const pkgDir = join(root, "node_modules", pkg);
      if (!existsSync(join(pkgDir, "package.json"))) continue;
      const sub = imp.path.slice(pkg.length + 1);
      const entry = resolveExport(pkgDir, sub);
      if (entry === undefined) continue;
      // Only the package's peers: its own dependencies install themselves.
      const peers = new Set(
        Object.keys(
          (JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Manifest)
            .peerDependencies ?? {},
        ),
      );
      for (const needed of packagesBehind(entry)) {
        if (!peers.has(needed)) continue;
        const where = decl.get(needed);
        const missing = where === undefined;
        if (!missing && (where !== "optional-peer" || OPT_IN_PEERS.has(needed))) continue;
        const key = `${imp.path}>${needed}`;
        if (reported.has(key)) continue;
        reported.add(key);
        findings.push({
          file,
          pkg: needed,
          reason: `required by "${imp.path}" (${relative(root, entry)}) ${
            missing ? "but not declared in package.json" : `and declared only as ${NOT_INSTALLED}`
          }`,
        });
      }
    }
  }
  return findings;
}

/** Every workspace manifest plus the root, so a package declared in any of them counts. */
function loadManifests(root: string): Manifest[] {
  const out: Manifest[] = [
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest,
  ];
  for (const file of new Bun.Glob("packages/*/package.json").scanSync({ cwd: root })) {
    out.push(JSON.parse(readFileSync(join(root, file), "utf8")) as Manifest);
  }
  return out;
}

export function run(root: string = ROOT): Finding[] {
  const manifests = loadManifests(root);
  const rootManifest = manifests[0]!;
  const decl = declared(rootManifest);
  const aliases = aliasPrefixes(root);
  const sources = new Map<string, string>();
  for (const file of new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scanSync({ cwd: root })) {
    if (SKIPPED.test(file) || file.endsWith(".d.ts")) continue;
    sources.set(file, readFileSync(join(root, file), "utf8"));
  }
  const findings: Finding[] = [];
  for (const [file, source] of sources) {
    findings.push(...checkFile(file, source, decl, rootManifest.name ?? "okengine", aliases));
  }
  findings.push(...checkAdapters(root, sources, decl));
  return findings;
}

if (import.meta.main) {
  const findings = run();
  if (findings.length === 0) {
    console.log("deps: every imported package is declared");
    process.exit(0);
  }
  console.error(`deps: ${findings.length} undeclared or misplaced import(s)\n`);
  for (const f of findings) console.error(`  ${f.pkg}  ${f.file}\n    ${f.reason}`);
  console.error(
    "\nDeclare the package in package.json (and run `bun install`), or stop importing it.",
  );
  process.exit(1);
}
