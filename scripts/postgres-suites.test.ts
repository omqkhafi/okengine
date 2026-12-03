import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as helpers from "../src/tables/test-helpers.ts";
import { POSTGRES_ONLY, shardFor } from "./ci-test-shards.ts";
import { POSTGRES_HELPERS, postgresSuiteFiles } from "./postgres-suites.ts";

const ROOT = join(import.meta.dir, "..");

describe("postgres suite list", () => {
  test("is not empty and holds the known engine suites", async () => {
    const files = await postgresSuiteFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const known of [
      "src/engine-state/concurrency.test.ts",
      "src/engine-state/compat-0-24.test.ts",
      "src/kernel/journal-boot.test.ts",
      "src/elements/store/okmodel.test.ts",
      "tests/postgres/wiring.test.ts",
    ]) {
      expect(files).toContain(known);
    }
  });

  test("leaves out suites that never touch a server", async () => {
    const files = await postgresSuiteFiles();
    expect(files).not.toContain("src/tables/tables.test.ts");
    expect(files).not.toContain("src/okid.test.ts");
  });

  test("keeps the wiring suite out of every shard", () => {
    expect(POSTGRES_ONLY).toContain("tests/postgres");
    expect(shardFor("tests/postgres/wiring.test.ts")).toBeNull();
  });

  test("names helpers that the test helper really exports", () => {
    for (const name of POSTGRES_HELPERS) expect(name in helpers).toBe(true);
  });
});

describe("ci.yml postgres job", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

  test("covers PostgreSQL 15 to 19 and does not cancel the other legs", () => {
    expect(yml).toContain("major: [15, 16, 17, 18, 19]");
    expect(yml).toContain("image: postgres:${{ matrix.major }}");
    expect(yml).toContain("OKE_TEST_POSTGRES_MAJOR: ${{ matrix.major }}");
    expect(yml).toContain("OKE_TEST_POSTGRES_URL:");
  });

  test("runs the list the script finds", () => {
    expect(yml).toContain("bun run test:postgres");
  });
});
