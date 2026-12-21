/**
 * G21 — package weight, packed the way the release packs it.
 *
 * `.github/workflows/release.yml` runs `scripts/publish.ts --npm-only --force`:
 * `bun run build` (the Console SPA), then `npm publish --ignore-scripts` in each
 * package. This bench does the same up to the upload: it exports a git ref into
 * a clean directory (so ignored local files such as `src/bench/results/` never
 * count), builds, and runs `npm pack --ignore-scripts`. Per package it reports
 * the tarball (compressed) and unpacked size, the file count, the 20 largest
 * files, the size by top directory, and what ships that is not library code:
 * tests, benches, fixtures, golden files, seeds. `files` is left as it is.
 *
 * Run: OKE_BENCH=1 bun test ./src/bench/g21-package-weight.bench.ts --timeout 600000
 * Env: OKE_BENCH_PACK_REF=<git ref> packs that ref instead of `HEAD`.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DISCLAIMER, HARDWARE, writeArtifact } from "./lib/report.ts";

const ENABLED = process.env.OKE_BENCH === "1";
const REF = process.env.OKE_BENCH_PACK_REF?.trim() || "HEAD";
const ROOT = `${import.meta.dir}/../..`;
/** The two packages the release publishes (`scripts/publish.ts`). */
const PACKAGES = [
  { name: "okengine", dir: "." },
  { name: "create-oke", dir: "packages/create-oke" },
] as const;

interface PackedFile {
  readonly path: string;
  readonly size: number;
}

/** What ships that a consumer of the library does not run. */
const CATEGORIES: ReadonlyArray<readonly [string, RegExp]> = [
  ["tests", /\.(?:test|spec)\.tsx?$/],
  ["benches", /\.bench(?:\.test)?\.tsx?$|(?:^|\/)src\/bench\//],
  [
    "fixtures",
    /(?:^|\/)(?:fixtures?|__fixtures__)\/|[.-]fixture\.[jt]sx?$|(?:^|\/)fixture\.[jt]sx?$/,
  ],
  ["golden and snapshot files", /\.golden\.|__snapshots__\/|\.snap$/],
  ["seeds", /(?:^|[/.-])seed[^/]*\.[jt]sx?$|[^/]*-seed[^/]*\.[jt]sx?$/],
  ["test helpers", /test-helpers[^/]*\.[jt]sx?$/],
];

/** Run a command, failing with its output. */
async function sh(cmd: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd.join(" ")} failed (${code}): ${err || out}`);
  return out;
}

/** Export `REF` into a clean directory that can build (dependencies linked). */
async function checkout(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oke-pack-"));
  await sh(["sh", "-c", `git archive ${REF} | tar -x -C ${dir}`], ROOT);
  await symlink(join(ROOT, "node_modules"), join(dir, "node_modules"));
  return dir;
}

/** `npm pack --ignore-scripts --json` of one package. */
async function pack(dir: string, into: string) {
  const out = await sh(
    ["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", into],
    dir,
  );
  const [packed] = JSON.parse(out) as Array<{
    size: number;
    unpackedSize: number;
    entryCount: number;
    files: PackedFile[];
  }>;
  return packed!;
}

describe.skipIf(!ENABLED)("G21 — package weight", () => {
  test("pack both packages the way the release does", async () => {
    const work = await checkout();
    const out = join(work, ".packed");
    try {
      await mkdir(out);
      // The release builds the Console before publishing okengine. `bun test` sets
      // NODE_ENV=test, which changes what Vite emits; the release builds in production.
      await sh(["bun", "run", "build"], work, { NODE_ENV: "production" });

      const metrics: Record<string, number> = {};
      const details: Record<string, unknown> = {
        ref: REF,
        commit: (await sh(["git", "rev-parse", REF], ROOT)).trim(),
      };
      for (const pkg of PACKAGES) {
        const packed = await pack(join(work, pkg.dir), out);
        const files = packed.files;
        const p = pkg.name;
        metrics[`${p}.tarballBytes`] = packed.size;
        metrics[`${p}.unpackedBytes`] = packed.unpackedSize;
        metrics[`${p}.files`] = packed.entryCount;

        const byDir = new Map<string, { files: number; bytes: number }>();
        for (const file of files) {
          const parts = file.path.split("/");
          const key = parts[0] === "src" ? parts.slice(0, 2).join("/") : parts[0]!;
          const entry = byDir.get(key) ?? { files: 0, bytes: 0 };
          entry.files++;
          entry.bytes += file.size;
          byDir.set(key, entry);
        }
        const shipped: Record<string, unknown> = {};
        for (const [name, pattern] of CATEGORIES) {
          const hits = files.filter((file) => pattern.test(file.path));
          const bytes = hits.reduce((sum, file) => sum + file.size, 0);
          metrics[`${p}.${name}.files`] = hits.length;
          metrics[`${p}.${name}.bytes`] = bytes;
          shipped[name] = {
            files: hits.length,
            bytes,
            paths: hits.map((file) => file.path).sort(),
          };
        }
        // The categories overlap (a seed's test is in both), so the total is a union.
        const apart = files.filter((file) =>
          CATEGORIES.some(([, pattern]) => pattern.test(file.path)),
        );
        metrics[`${p}.notLibrary.files`] = apart.length;
        metrics[`${p}.notLibrary.bytes`] = apart.reduce((sum, file) => sum + file.size, 0);
        details[p] = {
          largest: [...files]
            .sort((a, b) => b.size - a.size)
            .slice(0, 20)
            .map((file) => ({ path: file.path, bytes: file.size })),
          byDirectory: [...byDir]
            .sort((a, b) => b[1].bytes - a[1].bytes)
            .slice(0, 15)
            .map(([path, v]) => ({ path, ...v })),
          shipped,
        };
        console.log(
          `[G21] ${p}: ${packed.size} B tarball, ${packed.unpackedSize} B unpacked, ${packed.entryCount} files`,
        );
      }

      const path = await writeArtifact({
        group: "G21-package-weight",
        hardware: HARDWARE,
        disclaimer: DISCLAIMER,
        command: `OKE_BENCH=1 OKE_BENCH_PACK_REF=${REF} bun test ./src/bench/g21-package-weight.bench.ts --timeout 600000`,
        metrics,
        issues: [],
        fixes: [],
        remeasured: null,
        details,
      });
      console.log(`[G21] artifact: ${path}`);
      expect(metrics["okengine.tarballBytes"]).toBeGreaterThan(0);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 600_000);
});
