/**
 * `oke db seed` after `oke dev` connects as the app login. `oke dev` writes the
 * role URLs into `.env.local`; its schema sync writes the compose stack there
 * again, and that must not put the admin `DATABASE_URL` back (OKE1114).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devRoleUrls } from "../drivers/pg-roles.ts";
import { mergeDotenvAssignments, parseDotenv } from "../drivers/vault-dotenv-parse.ts";
import { readComposeEnv, resolveSqlEnv } from "./compose-env.ts";
import { syncDevSchema } from "./dev-schema-sync.ts";

const NAMES = [
  "DATABASE_URL",
  "MIGRATE_DATABASE_URL",
  "CONSOLE_DATABASE_URL",
  "VIEWER_DATABASE_URL",
  "VAULT_DATABASE_URL",
] as const;

const saved = NAMES.map((name) => [name, process.env[name]] as const);
const dirs: string[] = [];

afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A project whose `.env.local` is as `oke dev` leaves it after it made the roles. */
async function project(): Promise<{ dir: string; roles: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "oke-seed-env-"));
  dirs.push(dir);
  await Bun.write(
    join(dir, "oke.config.ts"),
    `export default { drivers: {}, images: { store: { sql: "postgres:18-alpine" } } };\n`,
  );
  for (const name of NAMES) delete process.env[name];
  await syncDevSchema(dir, "dev", { write: () => {}, pushFn: async () => 0 });
  const admin = (await readComposeEnv(dir)).get("OKE_STORE_SQL_URL")!;
  const roles = devRoleUrls(admin);
  const path = join(dir, ".env.local");
  await Bun.write(path, mergeDotenvAssignments(await Bun.file(path).text(), roles));
  return { dir, roles };
}

describe("the database URL after oke dev", () => {
  test("the schema sync keeps the app login, and oke db seed reads it", async () => {
    const { dir, roles } = await project();

    await syncDevSchema(dir, "dev", { write: () => {}, pushFn: async () => 0 });

    const file = parseDotenv(await Bun.file(join(dir, ".env.local")).text());
    expect(file.get("DATABASE_URL")).toBe(roles["DATABASE_URL"]);
    expect(new URL(file.get("DATABASE_URL")!).username).toBe("oke_app");
    const { overlay } = await resolveSqlEnv(dir, null, "dev");
    for (const name of NAMES) expect(overlay[name]).toBe(roles[name]!);
  });

  test("an exported variable still wins", async () => {
    const { dir } = await project();
    process.env.DATABASE_URL = "postgres://me:mine@db.example/own";
    const { overlay } = await resolveSqlEnv(dir, null, "dev");
    expect(overlay["DATABASE_URL"]).toBe("postgres://me:mine@db.example/own");
  });

  test("a project with no roles still gets the stack's DATABASE_URL", async () => {
    const { dir } = await project();
    const path = join(dir, ".env.local");
    await Bun.write(path, "");
    await syncDevSchema(dir, "dev", { write: () => {}, pushFn: async () => 0 });
    expect((await readComposeEnv(dir)).get("DATABASE_URL")).toBeDefined();
  });
});
