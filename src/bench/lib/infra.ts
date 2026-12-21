/**
 * Bench infra helpers — live-env resolution and condition polling.
 *
 * Env gating mirrors `src/kernel/horizontal.integration.test.ts`:
 * OKE_TEST_POSTGRES_URL (or OKE_TEST_POSTGRES=1 + DATABASE_URL /
 * OKE_STORE_SQL_URL) AND OKE_TEST_REDIS_URL (or REDIS_URL). Credentials are
 * resolved at runtime from the environment only — never printed or logged.
 */

import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";

/** The server the engine's real-PostgreSQL suites use — one definition, shared with the benches. */
export const LIVE_PG: string | undefined = OKE_TEST_POSTGRES_URL;

export const LIVE_REDIS =
  process.env.OKE_TEST_REDIS_URL?.trim() || process.env.REDIS_URL?.trim() || undefined;

/** Poll until `cond()` returns true (or timeout). */
export async function waitFor(cond: () => Promise<boolean>, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await Bun.sleep(20);
  }
  return false;
}
