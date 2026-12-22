#!/usr/bin/env bun
/**
 * Published-tarball gate for `okengine`.
 *
 * Runs `bun pm pack --dry-run` against the package root and fails when:
 *
 *   1. a repo-only file leaks in (tests, benches, fixtures, goldens, examples,
 *      repo tooling, dotfiles);
 *   2. a required file is missing (package.json, the bin, `dist/` entries,
 *      the schema, the docs folder);
 *   3. an export target is not in the tarball;
 *   4. a relative static import from a shipped file (transitively, starting
 *      at every export target and the bin) points at a file that is not in
 *      the tarball;
 *   5. a shipped file imports a bare package that the manifest does not
 *      declare as a dependency, peer or optional dependency;
 *   6. the packed tarball, installed into a fresh project with only its
 *      required dependencies, imports every subpath export under Bun. Optional
 *      peers (`zod`, `ajv`, …) must load lazily, so no subpath may need one
 *      just to import. `KNOWN_PEER_EXCEPTIONS` lists any subpath still
 *      blocked by a peer (none today). The install reads Bun's cache first and
 *      needs network only for what is not in it.
 *
 * `dist/` is built first, the same way `scripts/publish.ts` builds it before
 * `npm publish`, so the check sees what consumers will install.
 *
 * Usage: bun scripts/check-pack.ts
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { builtinModules } from "node:module";
import { join, dirname, relative, resolve } from "node:path";

const ROOT = join(import.meta.dir, "..");

interface Pkg {
  readonly name: string;
  readonly bin?: Record<string, string> | string;
  readonly exports: Record<string, unknown>;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Pkg;

const failures: string[] = [];
const warnings: string[] = [];
const fail = (msg: string): void => {
  failures.push(msg);
};

/** Paths that must never ship. Repo-only or test-only by construction. */
const FORBIDDEN: readonly { readonly re: RegExp; readonly why: string }[] = [
  { re: /(^|\/)[^/]+\.(test|spec|bench)\.tsx?$/, why: "test/bench file" },
  { re: /^src\/bench\//, why: "src/bench/** is benchmark tooling" },
  { re: /(^|\/)fixtures?\//, why: "fixture directory" },
  { re: /\.fixtures?\.tsx?$/, why: "fixture module" },
  { re: /\.golden\.json$/, why: "golden snapshot" },
  {
    re: /^(examples|tests|scripts|packages|docs|\.github|\.cursor|\.agents|\.githooks|claude)\//,
    why: "repo-only directory",
  },
  { re: /(^|\/)\.[^/]+$/, why: "dotfile" },
  { re: /(^|\/)node_modules\//, why: "node_modules" },
  { re: /^site\/(?!content\/docs\/)/, why: "site outside content/docs" },
];

const REQUIRED: readonly string[] = [
  "package.json",
  "LICENSE",
  "README.md",
  "manifest.v1.schema.json",
  "dist/index.js",
];

// ── 1. Pack ────────────────────────────────────────────────────────────────

async function run(cmd: readonly string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([...cmd], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: `${stdout}\n${stderr}` };
}

const build = await run(["bun", "run", "build:lib"]);
if (build.code !== 0) {
  console.error(build.out);
  console.error("check-pack: build:lib failed; dist/ is required for the tarball.");
  process.exit(1);
}

const pack = await run(["bun", "pm", "pack", "--dry-run", "--ignore-scripts"]);
if (pack.code !== 0) {
  console.error(pack.out);
  console.error("check-pack: bun pm pack --dry-run failed.");
  process.exit(1);
}

const packed = new Set<string>();
for (const line of pack.out.split("\n")) {
  const m = /^packed\s+\S+\s+(.+)$/.exec(line.trim());
  if (m) packed.add(m[1]!.trim());
}
const unpacked = /Unpacked size:\s*(.+)$/m.exec(pack.out)?.[1]?.trim() ?? "?";
console.log(`check-pack: ${packed.size} files, unpacked ${unpacked}`);
if (packed.size === 0) {
  console.error(pack.out);
  console.error("check-pack: no files reported by bun pm pack.");
  process.exit(1);
}

// ── 2. Leaks and required files ────────────────────────────────────────────

for (const file of packed) {
  for (const rule of FORBIDDEN) {
    if (rule.re.test(file)) fail(`leak: ${file} (${rule.why})`);
  }
}
for (const file of REQUIRED) {
  if (!packed.has(file)) fail(`missing required file: ${file}`);
}
if (![...packed].some((f) => f.startsWith("site/content/docs/"))) {
  fail("missing docs: no site/content/docs/** in the tarball");
}

// ── 3. Export and bin targets ──────────────────────────────────────────────

const targetsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(targetsOf);
  return [];
};

const toPackedPath = (target: string): string => target.replace(/^\.\//, "");

const entryTargets: string[] = [];
for (const [subpath, value] of Object.entries(pkg.exports)) {
  if (subpath.includes("*")) {
    // Wildcard exports map to a directory; verify at least one shipped file exists.
    const dir = toPackedPath(targetsOf(value)[0]!).replace(/\*.*$/, "");
    if (![...packed].some((f) => f.startsWith(dir) && !f.endsWith("/"))) {
      fail(`export ${subpath}: no file under ${dir} in the tarball`);
    }
    continue;
  }
  for (const target of targetsOf(value)) {
    const p = toPackedPath(target);
    if (!packed.has(p)) fail(`export ${subpath} → ${target}: not in the tarball`);
    else entryTargets.push(p);
  }
}
if (typeof pkg.bin === "string") entryTargets.push(pkg.bin);
else for (const target of Object.values(pkg.bin ?? {})) entryTargets.push(toPackedPath(target));
for (const target of entryTargets) {
  if (!packed.has(target)) fail(`bin/export target not in the tarball: ${target}`);
}

// ── 4 & 5. Static import closure ───────────────────────────────────────────

const DECLARED = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
  ...Object.keys(pkg.optionalDependencies ?? {}),
]);
const NODE_BUILTINS = new Set(builtinModules);
const isBuiltin = (spec: string): boolean =>
  spec.startsWith("node:") || spec === "bun" || spec.startsWith("bun:") || NODE_BUILTINS.has(spec);
const packageNameOf = (spec: string): string => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
};

const CANDIDATE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
];
function resolveRelative(from: string, spec: string): string | null {
  const base = relative(ROOT, resolve(ROOT, dirname(from), spec)).replace(/\\/g, "/");
  const stems = [base];
  if (base.endsWith(".js")) stems.push(base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx");
  for (const stem of stems) {
    for (const suffix of CANDIDATE_SUFFIXES) {
      const candidate = stem + suffix;
      if (packed.has(candidate)) return candidate;
    }
  }
  return null;
}

function resolveSelf(spec: string): string | null {
  // okengine/<subpath> → the export target, if declared.
  const sub = spec === pkg.name ? "." : `./${spec.slice(pkg.name.length + 1)}`;
  if (!(sub in pkg.exports)) return null;
  const first = targetsOf(pkg.exports[sub])[0];
  return first ? toPackedPath(first) : null;
}

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts", trimUnusedImports: false }),
  tsx: new Bun.Transpiler({ loader: "tsx", trimUnusedImports: false }),
  js: new Bun.Transpiler({ loader: "js", trimUnusedImports: false }),
} as const;
const queue = [...new Set(entryTargets)];
const visited = new Set<string>();
let scanned = 0;
while (queue.length > 0) {
  const file = queue.shift()!;
  if (visited.has(file)) continue;
  visited.add(file);
  if (!/\.(ts|tsx|js|mjs)$/.test(file)) continue;
  const abs = join(ROOT, file);
  if (!existsSync(abs) || !statSync(abs).isFile()) continue;
  scanned += 1;
  const source = readFileSync(abs, "utf8").replace(/^#!.*\n/, "\n");
  const ext = file.slice(file.lastIndexOf(".") + 1) as "ts" | "tsx" | "js";
  const transpiler = transpilers[ext === "mjs" ? "js" : ext] ?? transpilers.ts;
  let imports: readonly { path: string; kind: string }[];
  try {
    imports = transpiler.scanImports(source);
  } catch (err) {
    fail(`cannot parse ${file}: ${String(err).split("\n")[0]}`);
    continue;
  }
  for (const imp of imports) {
    const spec = imp.path;
    if (spec.startsWith(".")) {
      const hit = resolveRelative(file, spec);
      if (!hit) fail(`${file} imports ${spec}: target not in the tarball`);
      else queue.push(hit);
      continue;
    }
    if (spec === pkg.name || spec.startsWith(`${pkg.name}/`)) {
      const hit = resolveSelf(spec);
      if (!hit) fail(`${file} imports ${spec}: no matching export`);
      else queue.push(hit);
      continue;
    }
    if (isBuiltin(spec)) continue;
    if (!DECLARED.has(packageNameOf(spec))) {
      // A static import that the package does not declare breaks every consumer.
      // A dynamic import() runs only on the code path that needs it; report it
      // so it is reviewed, but do not fail on it.
      const msg = `${file} imports ${spec}: not declared in dependencies/peerDependencies`;
      if (imp.kind === "dynamic-import") warnings.push(msg);
      else fail(msg);
    }
  }
}

console.log(`check-pack: scanned ${scanned} shipped modules reachable from exports and bin`);
for (const w of [...new Set(warnings)]) console.warn(`check-pack: warning: ${w}`);

// ── 6. Install the tarball and import every subpath ───────────────────────

/**
 * Subpaths that still need an optional peer to import, with the peer. Each
 * entry must still fail for that peer: when it starts importing, delete it.
 */
const KNOWN_PEER_EXCEPTIONS: Readonly<Record<string, string>> = {};

const importable: string[] = [];
if (failures.length === 0) {
  const work = mkdtempSync(join(tmpdir(), "oke-check-pack-"));
  try {
    const packed = await run(["bun", "pm", "pack", "--ignore-scripts", "--destination", work]);
    const tarball = /([^\s/]+\.tgz)/.exec(packed.out)?.[1];
    if (packed.code !== 0 || !tarball) {
      fail(`install check: bun pm pack failed\n${packed.out}`);
    } else {
      const project = join(work, "project");
      mkdirSync(project);
      writeFileSync(
        join(project, "package.json"),
        JSON.stringify({ name: "check-pack-consumer", private: true, type: "module" }),
      );
      // The local cache first: offline, a warm cache is enough.
      const install = Bun.spawnSync(
        ["bun", "add", join(work, tarball), "--ignore-scripts", "--prefer-offline"],
        { cwd: project, stdout: "pipe", stderr: "pipe" },
      );
      const stderr = install.stderr.toString();
      // `error: ConnectionRefused downloading package manifest <name>` and its kin.
      const unreachable = /error: (\w+) downloading (?:package manifest|tarball) (\S+)/.exec(
        stderr,
      );
      if (install.exitCode !== 0 && unreachable) {
        fail(
          `install check: the install step needs network: ${unreachable[2]} is not in Bun's cache ` +
            `and could not be downloaded (${unreachable[1]})`,
        );
      } else if (install.exitCode !== 0) {
        fail(`install check: bun add <tarball> failed\n${stderr}`);
      } else {
        const subpaths = Object.keys(pkg.exports).filter((k) => !k.includes("*"));
        const results = await Promise.all(
          subpaths.map(async (sub) => {
            const spec = sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
            const proc = Bun.spawn(["bun", "-e", `await import(${JSON.stringify(spec)})`], {
              cwd: project,
              stdout: "pipe",
              stderr: "pipe",
            });
            const [stderr, code] = await Promise.all([
              new Response(proc.stderr).text(),
              proc.exited,
            ]);
            return { sub, spec, code, stderr };
          }),
        );
        for (const { sub, spec, code, stderr } of results) {
          const missing = /Cannot find (?:package|module) '([^']+)'/.exec(stderr)?.[1];
          const known = KNOWN_PEER_EXCEPTIONS[sub];
          if (code === 0) {
            importable.push(sub);
            if (known)
              fail(`${spec} now imports without ${known}: remove it from KNOWN_PEER_EXCEPTIONS`);
          } else if (known && missing !== undefined && packageNameOf(missing) === known) {
            continue; // Known: still blocked by that peer.
          } else {
            const detail = stderr.split("\n").find((l) => /error|Cannot find/i.test(l)) ?? stderr;
            fail(`${spec} does not import with only required dependencies: ${detail.trim()}`);
          }
        }
        const total = results.length;
        const blocked = total - importable.length;
        const peers = [...new Set(Object.values(KNOWN_PEER_EXCEPTIONS))].join(", ");
        console.log(
          `check-pack: ${importable.length}/${total} subpaths import with only required dependencies` +
            (blocked === 0 ? "" : ` (${blocked} blocked by known peers: ${peers})`),
        );
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── Result ────────────────────────────────────────────────────────────────

if (failures.length > 0) {
  console.error(`\ncheck-pack: ${failures.length} problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("check-pack: ok");
