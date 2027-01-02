import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, declared, importedPackages, packageOf, run } from "./check-deps.ts";

describe("check-deps", () => {
  test("packageOf keeps the package, drops builtins and relative paths", () => {
    expect(packageOf("okmodel/pg/bun")).toBe("okmodel");
    expect(packageOf("@scope/name/sub")).toBe("@scope/name");
    expect(packageOf("node:fs")).toBeUndefined();
    expect(packageOf("fs/promises")).toBeUndefined();
    expect(packageOf("bun:test")).toBeUndefined();
    expect(packageOf("./x.ts")).toBeUndefined();
  });

  test("importedPackages ignores type-only imports and aliases", () => {
    const src = `import type { A } from "t1"; import { b } from "r1"; const c = await import("r2");
      import x from "@/lib/x";`;
    expect(importedPackages(src, false, ["@/"]).sort()).toEqual(["r1", "r2"]);
  });

  test("an import with no declaration fails, a dev-only one fails in shipped code", () => {
    const decl = declared({ dependencies: { a: "1" }, devDependencies: { b: "1" } });
    const src = `import "a"; import "b"; import "c";`;
    expect(checkFile("src/x.ts", src, decl, "self").map((f) => f.pkg)).toEqual(["b", "c"]);
    // Tests may use devDependencies.
    expect(checkFile("src/x.test.ts", src, decl, "self").map((f) => f.pkg)).toEqual(["c"]);
  });

  test("an optional peer is not enough for shipped code unless a user opts into it", () => {
    const decl = declared({
      peerDependencies: { postgres: "1", zod: "1" },
      peerDependenciesMeta: { postgres: { optional: true }, zod: { optional: true } },
    });
    const src = `import "postgres"; import "zod";`;
    expect(checkFile("src/x.ts", src, decl, "self").map((f) => f.pkg)).toEqual(["postgres"]);
    expect(checkFile("src/x.test.ts", src, decl, "self")).toEqual([]);
  });

  test("the Postgres driver ships with the package: a new app needs it for `oke db`", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies["postgres"]).toBeDefined();
  });

  test("this repo declares everything it imports, adapter drivers included", () => {
    expect(run()).toEqual([]);
  });
});

describe("Bun pin", () => {
  test(".bun-version, packageManager and engines name the same Bun", () => {
    const root = join(import.meta.dir, "..");
    const pinned = readFileSync(join(root, ".bun-version"), "utf8").trim();
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      packageManager: string;
      engines: { bun: string };
    };
    expect(pkg.packageManager).toBe(`bun@${pinned}`);
    expect(pkg.engines.bun).toBe(`>=${pinned}`);
  });
});
