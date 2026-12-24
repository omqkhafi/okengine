import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { redisSuiteFiles } from "./redis-suites.ts";

const ROOT = join(import.meta.dir, "..");

describe("redis suite list", () => {
  test("holds the known Redis suites", async () => {
    const files = await redisSuiteFiles();
    for (const known of [
      "src/drivers/conformance.test.ts",
      "src/drivers/signal-compete.test.ts",
      "src/elements/gate.test.ts",
      "src/elements/signal/delivery-modes.test.ts",
      "src/kernel/horizontal.integration.test.ts",
    ]) {
      expect(files).toContain(known);
    }
  });
});

describe("ci.yml redis job", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

  test("starts Redis and sets what the suites read", () => {
    expect(yml).toContain("image: redis:7");
    expect(yml).toContain("OKE_TEST_REDIS_URL:");
    expect(yml).toContain("TEST_FILES: ${{ needs.changes.outputs.redis_files }}");
  });
});
