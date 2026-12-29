/** The Console reaches SQL through the OKModel client, never through the table-map store. */
import { expect, test } from "bun:test";
import { join } from "node:path";

const LEGACY =
  /(?:from|import)\s*\(?\s*["'][^"']*(?:sql-session|schema-decl|store\/table|sql-condition|rls-identity|pg-rls)(?:\.ts)?["']|\bmemorySqlDriver\b/;

test("the pattern finds each legacy import", () => {
  for (const line of [
    'import { x } from "../../elements/store/sql-session.ts";',
    'export * from "../store/table.ts";',
    'await import("../../drivers/pg-rls.ts")',
    "const driver = memorySqlDriver;",
  ]) {
    expect(LEGACY.test(line)).toBe(true);
  }
  expect(LEGACY.test('import { storeTree } from "../lib/store-tree.ts";')).toBe(false);
});

test("no file under src/console uses the table-map store", async () => {
  const found: string[] = [];
  for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan({ cwd: import.meta.dir })) {
    if (file === "import-guard.test.ts" || file.includes("node_modules/")) continue;
    if (LEGACY.test(await Bun.file(join(import.meta.dir, file)).text())) found.push(file);
  }
  expect(found).toEqual([]);
});
