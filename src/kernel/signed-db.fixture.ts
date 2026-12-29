/**
 * Databases for the signed-context suites that need the five real logins: a
 * signed `rlsTenancy` schema applied with `okm generate` and `okm migrate apply`,
 * into its own database, from a throwaway app directory with the roles of the
 * starter. `okmodel/testing` creates a signed schema too, but it runs as one role
 * it makes itself; use it where separate logins are not the point.
 */
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runOkm } from "../cli/okmodel/okm.ts";
import { provisionDevRoles } from "../cli/okmodel/roles.ts";
import { devRoleUrls, OKE_DB_URL_ENV, type OkeDbRoleKey } from "../drivers/pg-roles.ts";

/** The five role names of one suite. */
export type RoleNames = Readonly<Record<OkeDbRoleKey, string>>;

/** Fresh role names, so a shared server never meets another suite's. */
export function roleNames(): RoleNames {
  const id = crypto.randomUUID().replaceAll("-", "").slice(0, 8);
  return {
    migrate: `oke_migrate_${id}`,
    app: `oke_app_${id}`,
    console: `oke_console_${id}`,
    vault: `oke_vault_${id}`,
    viewer: `oke_viewer_${id}`,
  };
}

/** The `roles` of the starter's `okmodel.config.ts`. */
function starterRoles(names: RoleNames): string {
  return `{
    migration: { name: "${names.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${names.app}", env: "DATABASE_URL" },
    reporting: { name: "${names.viewer}", env: "VIEWER_DATABASE_URL" },
    console: { name: "${names.console}", env: "CONSOLE_DATABASE_URL", memberOf: [{ role: "app", inherit: false }] },
    vault: { name: "${names.vault}", env: "VAULT_DATABASE_URL" },
  }`;
}

/** The starter's roles before the viewer login: the Console's login skipped policies. */
function previousRoles(names: RoleNames): string {
  return `{
    migration: { name: "${names.migrate}", env: "MIGRATE_DATABASE_URL" },
    app: { name: "${names.app}", env: "DATABASE_URL" },
    console: { name: "${names.console}", env: "CONSOLE_DATABASE_URL", bypassRls: "the Console operator reads across tenants", memberOf: ["app"] },
    vault: { name: "${names.vault}", env: "VAULT_DATABASE_URL" },
  }`;
}

async function writeConfig(root: string, roles: string): Promise<void> {
  await Bun.write(
    join(root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./schema.ts",
  migrations: "./migrations",
  database: process.env.MIGRATE_DATABASE_URL ?? process.env.DATABASE_URL!,
  roles: ${roles},
});
`,
  );
}

/** A throwaway app directory `okm` runs in. */
async function okmProject(schemaSource: string, roles: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "oke-signed-"));
  await symlink(
    new URL("../../node_modules", import.meta.url).pathname,
    join(root, "node_modules"),
  );
  await writeConfig(root, roles);
  await Bun.write(join(root, "schema.ts"), schemaSource);
  return root;
}

async function okm(root: string, args: readonly string[], overlay: Record<string, string>) {
  const run = await runOkm(root, args, { overlay });
  if (run.envelope?.ok !== true) {
    throw new Error(`okm ${args.join(" ")} failed: ${JSON.stringify(run)}`);
  }
}

/** A database with the five roles and the schema applied. */
export interface SignedPostgres {
  /** The admin URL of the database. */
  readonly adminUrl: string;
  readonly names: RoleNames;
  /**
   * The app's `.okm` folder. `connect({ catalogDir })` needs it when a policy targets a
   * role whose name is not its key, or OKModel 0.12.4 stops with OKM1520.
   */
  readonly catalogDir: string;
  /** Each role's login URL. */
  readonly urls: Readonly<Record<OkeDbRoleKey, string>>;
  /** The app directory `okm` runs in: its `migrations/` folder holds what was generated. */
  readonly root: string;
  /** `okm generate` again, with these variables for the schema module. */
  generate(name: string, env: Record<string, string>, args?: readonly string[]): Promise<void>;
  /** `okm migrate apply` again, with these variables for the schema module. */
  apply(env: Record<string, string>, args?: readonly string[]): Promise<void>;
  /**
   * What an app made with `previousRoles` does to upgrade: the starter's config, then
   * `oke dev` (the roles), `okm generate` and `okm migrate apply`.
   */
  upgrade(): Promise<void>;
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
 * @param generate - More arguments of `okm generate` (`--ack CODE="reason"`)
 * @param options - `previousRoles` starts from the four roles of the release before
 */
export async function signedPostgres(
  server: string,
  schemaSource: string,
  env: Record<string, string> = {},
  generate: readonly string[] = [],
  options: { readonly previousRoles?: boolean } = {},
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
  const root = await okmProject(
    schemaSource,
    options.previousRoles === true ? previousRoles(names) : starterRoles(names),
  );
  const applyRoles = async () => {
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
  };
  await applyRoles();
  await okm(root, ["generate", "init", ...generate], overlay);
  await okm(root, ["migrate", "apply"], overlay);
  return {
    adminUrl,
    names,
    catalogDir: join(root, ".okm"),
    urls: {
      app: role[OKE_DB_URL_ENV.app]!,
      migrate: role[OKE_DB_URL_ENV.migrate]!,
      console: role[OKE_DB_URL_ENV.console]!,
      vault: role[OKE_DB_URL_ENV.vault]!,
      viewer: role[OKE_DB_URL_ENV.viewer]!,
    },
    root,
    generate: (name, next, args = []) =>
      okm(root, ["generate", name, ...args], { ...role, ...next }),
    apply: (next, args = []) => okm(root, ["migrate", "apply", ...args], { ...role, ...next }),
    async upgrade() {
      await writeConfig(root, starterRoles(names));
      await applyRoles();
      await okm(root, ["generate", "viewer"], overlay);
      await okm(root, ["migrate", "apply"], overlay);
    },
    async drop() {
      await onServer(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      for (const name of Object.values(names)) {
        await onServer(`DROP ROLE IF EXISTS "${name}"`).catch(() => undefined);
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
