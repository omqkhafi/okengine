import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as helpers from "../src/tables/test-helpers.ts";
import { ALL_MAJORS, packTests, POSTGRES_ONLY, PR_MAJOR } from "./ci/plan.ts";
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
    expect(files).not.toContain("src/term.test.ts");
  });

  test("marks the wiring suite as one only the postgres job runs", () => {
    expect(POSTGRES_ONLY).toContain("tests/postgres");
    expect(packTests(["a.test.ts"])[0]!.files).toEqual(["a.test.ts"]);
  });

  test("names helpers that the test helper really exports", () => {
    for (const name of POSTGRES_HELPERS) expect(name in helpers).toBe(true);
  });
});

describe("ci.yml postgres job", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

  test("takes the majors from the plan and does not cancel the other legs", () => {
    expect(ALL_MAJORS).toEqual([15, 16, 17, 18, 19]);
    expect(PR_MAJOR).toBe(18);
    expect(yml).toContain("include: ${{ fromJSON(needs.changes.outputs.postgres) }}");
    expect(yml).toContain("fail-fast: false");
    expect(yml).toContain("image: postgres:${{ matrix.major }}");
    expect(yml).toContain("OKE_TEST_POSTGRES_MAJOR: ${{ matrix.major }}");
    expect(yml).toContain("OKE_TEST_POSTGRES_URL:");
  });

  test("runs the suites the plan picked", () => {
    expect(yml).toContain("TEST_FILES: ${{ matrix.files }}");
  });
});
