#!/usr/bin/env bun
/**
 * Runs the test files the plan gave a job, from `TEST_FILES` (space or newline
 * separated). The list comes through the environment, so a file name is never
 * part of a shell command.
 */

import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const files = (process.env.TEST_FILES ?? "").split(/\s+/).filter(Boolean);
if (files.length === 0) {
  console.error("run-tests: TEST_FILES is empty. The plan starts no job with nothing to run.");
  process.exit(1);
}
console.log(`run-tests: ${files.length} files`);
// `./` makes each argument one exact file instead of a name filter.
const child = Bun.spawn(["bun", "test", ...files.map((file) => `./${file}`)], {
  cwd: ROOT,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await child.exited);
