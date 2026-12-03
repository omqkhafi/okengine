import { defineConfig } from "okmodel/migrate";

export default defineConfig({
  schema: "./db/schema.ts",
  database: "postgres://localhost:5432/okmodel_fixture",
});
