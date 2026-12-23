import { defineConfig } from "okmodel/migrate";

/**
 * `okm` config for Keel — `oke db`, `oke dev` and `okm generate | migrate | check` read it,
 * and so does the schema-facts step of `oke build` / `oke dev` (its `schema` path).
 *
 * Four database roles, one per kind of work. Each URL is in its own variable;
 * the config holds names, never a password. `oke dev` creates the four on the local
 * database; for any other database run `okm roles apply --admin-env <NAME>` once.
 *
 * | Role          | Variable               | Does                                            |
 * | ------------- | ---------------------- | ----------------------------------------------- |
 * | `oke_migrate` | `MIGRATE_DATABASE_URL` | owns the schema, runs DDL (`oke migrate`)       |
 * | `oke_app`     | `DATABASE_URL`         | the runtime: DML only, always under RLS         |
 * | `oke_console` | `CONSOLE_DATABASE_URL` | the team's Console data tool: bypasses RLS, no DDL |
 * | `oke_vault`   | `VAULT_DATABASE_URL`   | the built-in vault: the vault tables, nothing else |
 */
export default defineConfig({
  schema: "./src/db/schema.ts",
  migrations: "./src/db/migrations",
  // Migrations connect as the migration role.
  database:
    process.env.MIGRATE_DATABASE_URL ??
    process.env.DATABASE_URL ??
    "postgres://oke_migrate@localhost:5432/keel",
  roles: {
    migration: { name: "oke_migrate", env: "MIGRATE_DATABASE_URL" },
    app: { name: "oke_app", env: "DATABASE_URL" },
    // Not an end-user role: the developer team's data tool. It sees every tenant and
    // can `SET LOCAL ROLE oke_app` to see what the app sees. It is also the login of
    // the Console's operator store: the Console tables give oke_app nothing, so the
    // Console needs CONSOLE_DATABASE_URL (OKE1117 without it).
    console: {
      name: "oke_console",
      env: "CONSOLE_DATABASE_URL",
      bypassRls: "Console data admin",
      memberOf: ["app"],
    },
    // The built-in vault's own login: DML on the vault tables and nothing else. The app
    // and Console roles hold nothing there, and no role is a member of this one.
    vault: { name: "oke_vault", env: "VAULT_DATABASE_URL" },
  },
});
