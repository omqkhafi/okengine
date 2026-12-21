/**
 * Proves the CI postgres job tests a real server, so it cannot go green by
 * skipping every suite. It fails by design wherever `CI` is set and no server
 * is wired, so it sits outside the test shards (`POSTGRES_ONLY` in
 * `scripts/ci-test-shards.ts`) and only `bun run test:postgres` runs it in CI.
 *
 * Outside CI it skips, like the suites it guards.
 */
import { describe, expect, test } from "bun:test";

const inCi = Boolean(process.env.CI);
const url = process.env.OKE_TEST_POSTGRES_URL?.trim();
const wanted = process.env.OKE_TEST_POSTGRES_MAJOR?.trim();

describe.skipIf(!inCi)("CI postgres wiring", () => {
  test("OKE_TEST_POSTGRES_URL and OKE_TEST_POSTGRES_MAJOR are set", () => {
    expect(url).toBeTruthy();
    expect(wanted).toMatch(/^\d+$/);
  });

  test("the server answers and is the major this leg asked for", async () => {
    const sql = new Bun.SQL(url!, { max: 1 });
    try {
      const rows = (await sql`select current_setting('server_version_num')::int as num`) as Array<{
        num: number;
      }>;
      expect(Math.floor(rows[0]!.num / 10000)).toBe(Number(wanted));
    } finally {
      await sql.close();
    }
  });
});
