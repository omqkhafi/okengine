#!/usr/bin/env bun
/**
 * The test files that need a real PostgreSQL server, found by what they read.
 * A suite added later joins the CI job (`postgres · <major>` in ci.yml) on its own,
 * when scripts/ci/plan.ts picks it.
 *
 * Usage:
 *   bun scripts/postgres-suites.ts          # print the list, one path per line
 *   bun run test:postgres [bun test args]   # run it against OKE_TEST_POSTGRES_URL
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** Exports of `src/tables/test-helpers.ts` that open the server, besides the variable itself. */
export const POSTGRES_HELPERS: readonly string[] = [
  "okeModelVariants",
  "openOkeSecondClient",
  "isolatedPostgres",
];

const NEEDS_SERVER = new RegExp(`\\b(?:OKE_TEST_POSTGRES_URL|${POSTGRES_HELPERS.join("|")})\\b`);

/** Not test suites of this repo: dependencies, Playwright specs, starters, examples, the site. */
const SKIPPED =
  /^(?:tests\/console|packages\/create-oke\/templates|examples|site)\/|node_modules\//;

/**
 * Every test file that reads `OKE_TEST_POSTGRES_URL`, directly or through the
 * helpers in `src/tables/test-helpers.ts`. Repo-relative, sorted.
 *
 * @param root - Repository root
 */
export async function postgresSuiteFiles(root: string = ROOT): Promise<string[]> {
  return suiteFilesReading(NEEDS_SERVER, root);
}

/**
 * Every test file of this repo whose source matches `needle`. Repo-relative, sorted.
 *
 * @param needle - What a file must mention to need the server
 * @param root - Repository root
 */
export async function suiteFilesReading(needle: RegExp, root: string = ROOT): Promise<string[]> {
  const files: string[] = [];
  const glob = new Bun.Glob("**/*.{test,spec}.ts");
  for await (const file of glob.scan({ cwd: root, onlyFiles: true })) {
    if (SKIPPED.test(file)) continue;
    if (needle.test(readFileSync(join(root, file), "utf8"))) files.push(file);
  }
  return files.sort();
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const files = await postgresSuiteFiles();
  if (mode !== "--run") {
    console.log(files.join("\n"));
  } else if (!process.env.OKE_TEST_POSTGRES_URL?.trim()) {
    console.error(
      "test:postgres needs OKE_TEST_POSTGRES_URL, e.g. postgres://user:pass@host:5432/db",
    );
    process.exit(1);
  } else {
    console.log(`test:postgres: ${files.length} suites`);
    const child = Bun.spawn(["bun", "test", ...rest, ...files.map((file) => `./${file}`)], {
      cwd: ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(await child.exited);
  }
}
