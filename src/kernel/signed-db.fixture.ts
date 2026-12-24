/**
 * Databases for the signed-context suites. A signed `rlsTenancy` schema needs
 * `okm migrate apply`: it alone writes the signing keys, and `testing()` cannot
 * create it (OKModel 0.12.3). So a suite gets a throwaway app directory, with the
 * four roles of the starter, that `okm` runs in.
 */
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runOkm } from "../cli/okmodel/okm.ts";
import { provisionDevRoles } from "../cli/okmodel/roles.ts";
import { devRoleUrls, OKE_DB_URL_ENV, type OkeDbRoleKey } from "../drivers/pg-roles.ts";

/** The four role names of one suite. */
export type RoleNames = Readonly<Record<OkeDbRoleKey, string>>;

/** Fresh role names, so a shared server never meets another suite's. */
export function roleNames(): RoleNames {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return {
    migrate: `oke_migrate_${id}`,
    app: `oke_app_${id}`,
    console: `oke_console_${id}`,
    vault: `oke_vault_${id}`,
  };
}

/** A throwaway app directory `okm` runs in. */
async function okmProject(names: RoleNames, schemaSource: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oke-signed-"));
  await symlink(
    new URL("../../node_modules", import.meta.url).pathname,
    join(root, "node_modules"),
  );
  await Bun.write(
    join(root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL!,
  roles: {
    migration: { name: "${names.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${names.app}", env: "DATABASE_URL" },
    console: { name: "${names.console}", env: "CONSOLE_DATABASE_URL", bypassRls: "Console data admin", memberOf: ["app"] },
    vault: { name: "${names.vault}", env: "VAULT_DATABASE_URL" },
  },
});
`,
  );
  await Bun.write(join(root, "schema.ts"), schemaSource);
  return root;
}

async function okm(root: string, args: readonly string[], overlay: Record<string, string>) {
  const run = await runOkm(root, args, { overlay });
  if (run.envelope?.ok !== true) {
    throw new Error(`okm ${args.join(" ")} failed: ${JSON.stringify(run)}`);
  }
}

/**
 * The statements of the first migration `okm generate` writes, for a database
 * with no login (PGlite). The role names must exist there before they run.
 *
 * @param names - Roles the grants name
 * @param schemaSource - Source of the schema module
 */
export async function signedDdl(
  names: RoleNames,
  schemaSource: string,
): Promise<readonly string[]> {
  const root = await okmProject(names, schemaSource);
  try {
    await okm(root, ["generate", "init"], {
      DATABASE_URL: "postgres://offline@127.0.0.1:1/offline",
    });
    const text = await Bun.file(join(root, "migrations/0001_init.sql")).text();
    // One statement per step, each under its own `-- class:` header.
    return text
      .split(/^-- class: .*$/m)
      .map((step) => step.replaceAll(/^--.*$/gm, "").trim())
      .filter((step) => step !== "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A database with the four roles and the schema applied. */
export interface SignedPostgres {
  /** The admin URL of the database. */
  readonly adminUrl: string;
  readonly names: RoleNames;
  /** Each role's login URL. */
  readonly urls: Readonly<Record<OkeDbRoleKey, string>>;
  /** `okm migrate apply` again, with these variables for the schema module. */
  apply(env: Record<string, string>): Promise<void>;
  /** Drop the database, the roles, and the directory. */
  drop(): Promise<void>;
}

/**
 * Create a database on `server`, its roles with `okm roles apply`, and the
 * schema with `okm generate` and `okm migrate apply`.
 *
 * @param server - An admin URL of the server
 * @param schemaSource - Source of the schema module
 * @param env - Variables the schema module reads
 */
export async function signedPostgres(
  server: string,
  schemaSource: string,
  env: Record<string, string> = {},
): Promise<SignedPostgres> {
  const names = roleNames();
  const database = `oke_signed_${process.pid}_${names.app.slice(-8)}`;
  const onServer = async (statement: string) => {
    const sql = new Bun.SQL(server, { max: 1 });
    try {
      await sql.unsafe(statement);
    } finally {
      await sql.close();
    }
  };
  await onServer(`CREATE DATABASE "${database}"`);
  const url = new URL(server);
  url.pathname = `/${database}`;
  const adminUrl = url.toString();
  const role = devRoleUrls(adminUrl, names);
  const overlay = { ...role, ...env };
  const root = await okmProject(names, schemaSource);
  // `okm roles apply` imports the schema module in a child that inherits this env.
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const roles = await provisionDevRoles({ cwd: root, adminUrl, roles: names });
    if (!roles.ok) throw new Error(`okm roles apply failed: ${roles.reason}`);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await okm(root, ["generate", "init"], overlay);
  await okm(root, ["migrate", "apply"], overlay);
  return {
    adminUrl,
    names,
    urls: {
      app: role[OKE_DB_URL_ENV.app]!,
      migrate: role[OKE_DB_URL_ENV.migrate]!,
      console: role[OKE_DB_URL_ENV.console]!,
      vault: role[OKE_DB_URL_ENV.vault]!,
    },
    apply: (next) => okm(root, ["migrate", "apply"], { ...role, ...next }),
    async drop() {
      await onServer(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      for (const name of Object.values(names)) {
        await onServer(`DROP ROLE IF EXISTS "${name}"`).catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
