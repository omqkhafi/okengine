import { defineConfig } from "okmodel/migrate";

/**
 * `okm` config for Keel — `oke db`, `oke dev` and `okm generate | migrate | check` read it,
 * and so does the schema-facts step of `oke build` / `oke dev` (its `schema` path).
 *
 * Five database roles, one per kind of work. Each URL is in its own variable;
 * the config holds names, never a password. `oke dev` creates the five on the local
 * database; for any other database run this once, as an admin login:
 * `okm roles apply --admin-env <NAME> --transfer-schema-ownership`
 * The flag makes `oke_migrate` the owner of schema `public`. It also creates schemas
 * `oke` and `oke_console`, where the engine tables live, so `okm migrate apply` needs no
 * more rights. Only `okm migrate verify` needs `grant create on database <db> to oke_migrate`.
 *
 * | Role          | Variable               | Does                                                 |
 * | ------------- | ---------------------- | ---------------------------------------------------- |
 * | `oke_migrate` | `MIGRATE_DATABASE_URL` | owns the schema, runs DDL (`oke migrate`)            |
 * | `oke_app`     | `DATABASE_URL`         | the runtime: DML only, always under RLS              |
 * | `oke_console` | `CONSOLE_DATABASE_URL` | the Console's operator store and edits, no DDL       |
 * | `oke_viewer`  | `VIEWER_DATABASE_URL`  | the Console's reads: read-only, under RLS            |
 * | `oke_vault`   | `VAULT_DATABASE_URL`   | the built-in vault: the vault tables, nothing else   |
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
    // The Console's read login (data browser, view as, SQL box). It is read-only,
    // member of nothing, and every read passes row-level security.
    reporting: { name: "oke_viewer", env: "VIEWER_DATABASE_URL" },
    // The login of the Console's operator store: the Console tables give oke_app
    // nothing, so the Console needs CONSOLE_DATABASE_URL (OKE1117 without it). It edits
    // app tables only after `SET LOCAL ROLE oke_app`, so it holds none of the app's
    // rights by itself.
    console: {
      name: "oke_console",
      env: "CONSOLE_DATABASE_URL",
      memberOf: [{ role: "app", inherit: false }],
    },
    // The built-in vault's own login: DML on the vault tables and nothing else. The app
    // and Console roles hold nothing there, and no role is a member of this one.
    vault: { name: "oke_vault", env: "VAULT_DATABASE_URL" },
  },
});
