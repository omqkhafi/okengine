#!/usr/bin/env bun
/**
 * The test files that need a real Redis server, found by what they read.
 * A suite added later joins the CI job (`redis` in ci.yml) on its own.
 *
 * Usage:
 *   bun scripts/redis-suites.ts          # print the list, one path per line
 *   bun run test:redis [bun test args]   # run it against OKE_TEST_REDIS_URL
 */

import { join } from "node:path";

import { suiteFilesReading } from "./postgres-suites.ts";

const ROOT = join(import.meta.dir, "..");

const NEEDS_SERVER = /\b(?:OKE_TEST_REDIS_URL|startupRedisUrl)\b/;

/**
 * Every test file that reads `OKE_TEST_REDIS_URL`, directly or through
 * `startupRedisUrl()`. Repo-relative, sorted.
 *
 * @param root - Repository root
 */
export async function redisSuiteFiles(root: string = ROOT): Promise<string[]> {
  return suiteFilesReading(NEEDS_SERVER, root);
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2);
  const files = await redisSuiteFiles();
  if (mode !== "--run") {
    console.log(files.join("\n"));
  } else if (!process.env.OKE_TEST_REDIS_URL?.trim()) {
    console.error("test:redis needs OKE_TEST_REDIS_URL, e.g. redis://127.0.0.1:6379");
    process.exit(1);
  } else {
    console.log(`test:redis: ${files.length} suites`);
    const child = Bun.spawn(["bun", "test", ...rest, ...files.map((file) => `./${file}`)], {
      cwd: ROOT,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exit(await child.exited);
  }
}
