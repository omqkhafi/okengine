import { describe, expect, test } from "bun:test";
import { findDrizzle } from "./check-no-drizzle.ts";

function run(files: Record<string, string>, guards: string[] = []) {
  return findDrizzle(Object.keys(files), (p) => files[p], guards);
}

describe("findDrizzle", () => {
  test("flags text and paths in scanned roots, any case", () => {
    expect(run({ "src/a.ts": "ok\n// DRIZZLE", "site/db/drizzle.ts": "" })).toEqual([
      "src/a.ts:2: // DRIZZLE",
      "site/db/drizzle.ts: file path names Drizzle",
    ]);
  });

  test("ignores history and files outside the scanned roots", () => {
    expect(run({ "changelog.md": "drizzle", "scripts/x.ts": "drizzle" })).toEqual([]);
  });

  test("no manifest may name the ORM or the kit, the root one included", () => {
    expect(
      run({ "package.json": '"drizzle-orm": "1"', "tools/x/package.json": '"drizzle-kit": "1"' }),
    ).toEqual(["package.json: names drizzle-orm", "tools/x/package.json: names drizzle-kit"]);
  });

  test("an exception that is gone or clean fails, so the list only shrinks", () => {
    expect(run({ "src/clean.ts": "x" }, ["src/clean.ts", "src/gone.ts"])).toEqual([
      "src/clean.ts: listed as an exception but no longer names Drizzle",
      "src/gone.ts: listed as an exception but does not exist",
    ]);
  });
});
