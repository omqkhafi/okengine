/** Pooler detection for `oke doctor` — host and port patterns, no database. */
import { describe, expect, test } from "bun:test";
import { poolerOf } from "./doctor.ts";

describe("poolerOf", () => {
  const pooled: Array<[string, string]> = [
    ["postgres://u:p@aws-0-eu-west-1.pooler.supabase.com:6543/postgres", "Supavisor"],
    ["postgres://u:p@aws-0-eu-west-1.pooler.supabase.com:5432/postgres", "Supavisor"],
    ["postgres://u:p@ep-cool-name-123456-pooler.eu-west-2.aws.neon.tech/db", "the Neon pooler"],
    ["postgres://u:p@app.proxy-abc123xyz.eu-west-1.rds.amazonaws.com:5432/db", "RDS Proxy"],
    ["postgres://u:p@db.internal:6432/app", "PgBouncer"],
    ["postgres://u:p@pgbouncer.internal/app", "PgBouncer"],
    ["postgres://u:p@db.internal:5432/app?pgbouncer=true", "PgBouncer"],
  ];
  for (const [url, kind] of pooled) {
    test(`${kind}: ${new URL(url).hostname}`, () => expect(poolerOf(url)).toBe(kind));
  }
  const direct = [
    "postgres://u:p@localhost:5432/app",
    "postgres://u:p@ep-cool-name-123456.eu-west-2.aws.neon.tech/db",
    "postgres://u:p@mydb.abc123.eu-west-1.rds.amazonaws.com:5432/db",
    "postgres://u:p@db.abc.supabase.co:5432/postgres",
    "not a url",
  ];
  for (const url of direct)
    test(`direct: ${url.slice(0, 40)}`, () => expect(poolerOf(url)).toBeUndefined());
});
