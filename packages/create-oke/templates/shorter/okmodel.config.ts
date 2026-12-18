import { defineConfig } from "okmodel/migrate";

/**
 * `okm` config — `oke db`, `oke dev` and `okm generate | migrate | check` read it,
 * and so does the schema-facts step of `oke build` / `oke dev` (its `schema` path).
 */
export default defineConfig({
  schema: "./src/db/schema.ts",
  migrations: "./src/db/migrations",
  database:
    process.env.OKE_STORE_SQL_URL ?? process.env.DATABASE_URL ?? "postgres://localhost:5432/shorter",
});
