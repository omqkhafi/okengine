import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, declared, importedPackages, packageOf, run } from "./check-deps.ts";
import { testsFor } from "./ci-quick.ts";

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

  test("this repo declares everything it imports, adapter drivers included", () => {
    expect(run()).toEqual([]);
  });
});

describe("ci:quick test selection", () => {
  test("maps a changed source file to its sibling test and keeps changed tests", () => {
    const have = new Set(["src/a.test.ts", "src/b.test.ts", "scripts/check-deps.test.ts"]);
    const picked = testsFor(["src/a.ts", "src/b.test.ts", "src/c.ts", "README.md"], (p) =>
      have.has(p),
    );
    expect(picked).toEqual(["scripts/check-deps.test.ts", "src/a.test.ts", "src/b.test.ts"]);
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
