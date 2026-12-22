import { describe, expect, test } from "bun:test";
import { findDrizzle } from "./check-no-drizzle.ts";

function run(files: Record<string, string>, tableMap: string[] = [], guards: string[] = []) {
  return findDrizzle(Object.keys(files), (p) => files[p], tableMap, guards);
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

  test("root manifest may name the ORM only while the table-map store exists", () => {
    const files = { "package.json": '"drizzle-orm": "1"', "src/t.ts": "drizzle" };
    expect(run(files, ["src/t.ts"])).toEqual([]);
    expect(run({ "package.json": files["package.json"] })).toEqual([
      "package.json: names drizzle-orm",
    ]);
    expect(run({ ...files, "package.json": '"drizzle-kit": "1"' }, ["src/t.ts"])).toEqual([
      "package.json: names drizzle-kit",
    ]);
  });

  test("an exception that is gone or clean fails, so the list only shrinks", () => {
    expect(run({ "src/clean.ts": "x" }, ["src/clean.ts", "src/gone.ts"])).toEqual([
      "src/clean.ts: listed as an exception but no longer names Drizzle",
      "src/gone.ts: listed as an exception but does not exist",
    ]);
  });
});
