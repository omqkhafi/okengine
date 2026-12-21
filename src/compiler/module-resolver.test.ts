/**
 * The compiler's one import resolver: `baseUrl`, `paths` and `extends` of the
 * app's tsconfig, read the way TypeScript reads them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createModuleResolver, parseJsonc, readTsconfig } from "./module-resolver.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-resolver-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await Bun.write(join(root, path), text);
}

const SOURCES = [
  "src/a.ts",
  "src/lib/x.ts",
  "src/lib/index.ts",
  "src/lib/deep/y.tsx",
  "src/flows/main/get.ts",
  "vendor/z.ts",
];
const known = new Set(SOURCES);

async function resolverFor() {
  return createModuleResolver(known, await readTsconfig(root));
}

describe("parseJsonc", () => {
  test("comments, trailing commas, a BOM, and `//` inside a string", () => {
    expect(
      parseJsonc(`\uFEFF{
  // line
  "a": "http://x//y", /* block */
  "b": [1, 2,],
  "c": { "d": "q,}", },
}`),
    ).toEqual({ a: "http://x//y", b: [1, 2], c: { d: "q,}" } });
  });
});

describe("readTsconfig", () => {
  test("no tsconfig: nothing to read, nothing wrong", async () => {
    expect(await readTsconfig(root)).toEqual({ paths: [], files: [], problems: [] });
  });

  test("paths without baseUrl are relative to the config that declares them", async () => {
    await put("tsconfig.json", `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
    const cfg = await readTsconfig(root);
    expect(cfg.baseUrl).toBeUndefined();
    expect(cfg.paths).toEqual([{ pattern: "@/*", written: ["./src/*"], targets: ["src/*"] }]);
    expect(cfg.files).toEqual(["tsconfig.json"]);
  });

  test("paths are relative to baseUrl when there is one", async () => {
    await put(
      "tsconfig.json",
      `{ "compilerOptions": { "baseUrl": "src", "paths": { "@lib/*": ["lib/*"] } } }`,
    );
    const cfg = await readTsconfig(root);
    expect(cfg.baseUrl).toBe("src");
    expect(cfg.paths[0]!.targets).toEqual(["src/lib/*"]);
  });

  test("extends: a relative base, `paths` relative to the base that declares them", async () => {
    await put(
      "config/base.json",
      `{
  // shared by every app
  "compilerOptions": { "paths": { "@/*": ["../src/*"], "~/*": ["../vendor/*"] } },
}`,
    );
    await put("tsconfig.json", `{ "extends": "./config/base" }`);
    const cfg = await readTsconfig(root);
    expect(cfg.paths.map((p) => [p.pattern, p.targets[0]])).toEqual([
      ["@/*", "src/*"],
      ["~/*", "vendor/*"],
    ]);
    expect(cfg.files).toEqual(["tsconfig.json", "config/base.json"]);
  });

  test("extends: a child's `paths` replaces the parent's, its baseUrl is its own", async () => {
    await put(
      "base.json",
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "@old/*": ["a/*"] } } }`,
    );
    await put(
      "tsconfig.json",
      `{ "extends": "./base.json", "compilerOptions": { "paths": { "@/*": ["src/*"] } } }`,
    );
    const cfg = await readTsconfig(root);
    expect(cfg.baseUrl).toBe("");
    expect(cfg.paths.map((p) => p.pattern)).toEqual(["@/*"]);
    expect(cfg.paths[0]!.targets).toEqual(["src/*"]);
  });

  test("extends: a package, an array (the last entry wins), and a chain", async () => {
    await put(
      "node_modules/@acme/tsconfig/tsconfig.json",
      `{ "compilerOptions": { "baseUrl": ".", "paths": { "@pkg/*": ["vendor/*"] } } }`,
    );
    await put("one.json", `{ "compilerOptions": { "paths": { "@one/*": ["src/*"] } } }`);
    await put(
      "two.json",
      `{ "extends": "@acme/tsconfig", "compilerOptions": { "paths": { "@two/*": ["src/*"] } } }`,
    );
    await put("tsconfig.json", `{ "extends": ["./one.json", "./two.json"] }`);
    const cfg = await readTsconfig(root);
    expect(cfg.paths.map((p) => p.pattern)).toEqual(["@two/*"]);
    // `baseUrl` is inherited from the package's config, and `paths` read against it.
    expect(cfg.baseUrl).toBe("node_modules/@acme/tsconfig");
    expect(cfg.paths[0]!.targets).toEqual(["node_modules/@acme/tsconfig/src/*"]);
    expect(cfg.problems).toEqual([]);
  });

  test("a missing base, a loop and bad JSON are problems, not throws", async () => {
    await put("tsconfig.json", `{ "extends": ["./nope.json", "./loop.json"] }`);
    await put("loop.json", `{ "extends": "./tsconfig.json" }`);
    const cfg = await readTsconfig(root);
    expect(cfg.problems.some((p) => p.includes('"extends": "./nope.json" is not a file'))).toBe(
      true,
    );
    expect(cfg.problems.some((p) => p.includes("loops back"))).toBe(true);

    await put("tsconfig.json", `{ "compilerOptions": `);
    const bad = await readTsconfig(root);
    expect(bad.paths).toEqual([]);
    expect(bad.problems[0]).toContain("tsconfig.json: not readable as JSON");
  });

  test("a target outside the root names no source", async () => {
    await put(
      "tsconfig.json",
      `{ "compilerOptions": { "paths": { "@up/*": ["../elsewhere/*"] } } }`,
    );
    expect((await readTsconfig(root)).paths[0]!.targets).toEqual([undefined]);
  });

  test("jsconfig.json is read when there is no tsconfig.json", async () => {
    await put("jsconfig.json", `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
    expect((await readTsconfig(root)).paths).toHaveLength(1);
  });
});

describe("createModuleResolver", () => {
  const file = (resolved: unknown) => (resolved as { file?: string }).file;

  test("relative: extension, .js spelling, directory index, parent", async () => {
    const r = createModuleResolver(known);
    expect(file(r.resolve("src/flows/main/get.ts", "../../lib/x"))).toBe("src/lib/x.ts");
    expect(file(r.resolve("src/a.ts", "./lib"))).toBe("src/lib/index.ts");
    expect(file(r.resolve("src/a.ts", "./lib/x.js"))).toBe("src/lib/x.ts");
    expect(file(r.resolve("src/a.ts", "./lib/deep/y"))).toBe("src/lib/deep/y.tsx");
    expect(r.resolve("src/a.ts", "./nope")).toMatchObject({
      kind: "unresolved",
      tried: ["src/nope"],
    });
    expect(r.resolve("src/a.ts", "./logo.svg")).toEqual({ kind: "external" });
  });

  test("a package, a node: builtin and an absolute path are external", async () => {
    const r = await resolverFor();
    for (const spec of ["okengine", "okmodel/validate", "node:path", "/abs/x", "@scope/pkg/sub"]) {
      expect(r.resolve("src/a.ts", spec)).toEqual({ kind: "external" });
    }
  });

  test("an alias reaches a file, a directory index, and an extended config's alias", async () => {
    await put("base.json", `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
    await put("tsconfig.json", `{ "extends": "./base.json" }`);
    const r = await resolverFor();
    expect(file(r.resolve("src/flows/main/get.ts", "@/lib/x"))).toBe("src/lib/x.ts");
    expect(file(r.resolve("src/flows/main/get.ts", "@/lib"))).toBe("src/lib/index.ts");
    expect(file(r.resolve("src/flows/main/get.ts", "@/lib/deep/y"))).toBe("src/lib/deep/y.tsx");
  });

  test("the longest prefix wins, an exact key wins over a star, targets are tried in order", async () => {
    await put(
      "tsconfig.json",
      `{ "compilerOptions": { "paths": {
        "@/*": ["./src/*"],
        "@/lib/*": ["./nowhere/*", "./src/lib/*"],
        "@exact": ["./src/a.ts"],
        "@*": ["./vendor/*"]
      } } }`,
    );
    const r = await resolverFor();
    expect(file(r.resolve("src/a.ts", "@/lib/x"))).toBe("src/lib/x.ts");
    expect(file(r.resolve("src/a.ts", "@/a"))).toBe("src/a.ts");
    expect(file(r.resolve("src/a.ts", "@exact"))).toBe("src/a.ts");
    expect(file(r.resolve("src/a.ts", "@z"))).toBe("vendor/z.ts");
  });

  test("baseUrl: a bare path under it resolves; one that is not a source is a package", async () => {
    await put("tsconfig.json", `{ "compilerOptions": { "baseUrl": "src" } }`);
    const r = await resolverFor();
    expect(file(r.resolve("src/flows/main/get.ts", "lib/x"))).toBe("src/lib/x.ts");
    expect(r.resolve("src/a.ts", "zod")).toEqual({ kind: "external" });
  });

  test("an alias that resolves nowhere is unresolved, and names the entry and the places tried", async () => {
    await put("tsconfig.json", `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`);
    const r = await resolverFor();
    const hit = r.resolve("src/a.ts", "@/lib/missing");
    expect(hit).toMatchObject({
      kind: "unresolved",
      spec: "@/lib/missing",
      tried: ["src/lib/missing"],
    });
    expect((hit as { alias?: { pattern: string } }).alias?.pattern).toBe("@/*");
    expect(r.resolve("src/a.ts", "@/styles/app.css")).toEqual({ kind: "external" });
  });

  test("a catch-all `*` paths entry does not make every package a typo", async () => {
    await put("tsconfig.json", `{ "compilerOptions": { "paths": { "*": ["./types/*"] } } }`);
    const r = await resolverFor();
    expect(r.resolve("src/a.ts", "zod")).toEqual({ kind: "external" });
  });

  test("`..` out of the root names no source", async () => {
    const r = createModuleResolver(known);
    expect(r.resolve("src/a.ts", "../../../x")).toMatchObject({ kind: "unresolved", tried: [] });
  });
});
