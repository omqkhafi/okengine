import { describe, expect, test } from "bun:test";

import { isolatedPostgres, OKE_TEST_POSTGRES_URL } from "./test-helpers.ts";

describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)("isolatedPostgres", () => {
  async function run<T>(url: string, query: (sql: Bun.SQL) => Promise<T>): Promise<T> {
    const sql = new Bun.SQL(url, { max: 1 });
    try {
      return await query(sql);
    } finally {
      await sql.close();
    }
  }

  test("hands each caller its own empty database, and drop removes it", async () => {
    const one = (await isolatedPostgres())!;
    const two = (await isolatedPostgres())!;
    expect(one.url).not.toBe(two.url);

    await run(one.url, (sql) => sql.unsafe("create table only_in_one (id int)"));
    const seen = await run(two.url, (sql) =>
      sql.unsafe("select count(*)::int as n from pg_tables where schemaname = 'public'"),
    );
    expect(seen).toEqual([{ n: 0 }]);

    await one.drop();
    await one.drop();
    await expect(run(one.url, (sql) => sql.unsafe("select 1"))).rejects.toThrow();
    await two.drop();
  });

  test("takes the server and credentials of the base URL", async () => {
    const db = (await isolatedPostgres())!;
    const base = new URL(OKE_TEST_POSTGRES_URL!);
    const own = new URL(db.url);
    expect([own.protocol, own.username, own.password, own.host]).toEqual([
      base.protocol,
      base.username,
      base.password,
      base.host,
    ]);
    expect(own.pathname).toMatch(/^\/oke_test_\d+_[0-9a-f]{12}$/);
    await db.drop();
  });
});
