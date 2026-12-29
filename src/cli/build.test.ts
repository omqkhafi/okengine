/**
 * `oke build` regenerates `src/flows/index.ts` before bundling — real
 * before/after proof, not an assumption about the wiring.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleOptions, formatBundlerErrors, runBuild } from "./build.ts";

async function makeUnit(root: string, name: string): Promise<void> {
  const dir = join(root, "src/flows", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "index.ts"), "export const nothing = 1;\n");
}

describe("oke build — .adopt() barrel regeneration", () => {
  test("real before/after: no index.ts before build, real barrel content after", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-adopt-"));
    try {
      await makeUnit(root, "main");
      await makeUnit(root, "notes");

      const generatedPath = join(root, "src/flows/index.ts");
      await expect(readFile(generatedPath, "utf8")).rejects.toThrow();

      const code = await runBuild({
        rootDir: root,
        bundle: async () => ({ success: true, logs: "" }),
      });
      expect(code).toBe(0);

      const after = await readFile(generatedPath, "utf8");
      expect(after).toContain('import * as main from "./main/index.ts";');
      expect(after).toContain('import * as notes from "./notes/index.ts";');
      expect(after).toContain("export { main }");
      expect(after).toContain("export { notes }");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("regeneration runs before bundling, using the injected syncAdoptBarrel", async () => {
    const calls: string[] = [];
    const code = await runBuild({
      rootDir: "/fake/root",
      syncAdoptBarrel: async (rootDir) => {
        calls.push(`sync:${rootDir}`);
        return ["main", "notes"];
      },
      bundle: async () => {
        calls.push("bundle");
        return { success: true, logs: "" };
      },
    });
    expect(code).toBe(0);
    expect(calls).toEqual(["sync:/fake/root", "bundle"]);
  });

  test("bundle failure still returns non-zero after a successful sync", async () => {
    const code = await runBuild({
      rootDir: "/fake/root",
      syncAdoptBarrel: async () => [],
      bundle: async () => ({ success: false, logs: "boom" }),
    });
    expect(code).toBe(1);
  });
});

describe("oke build — OKModel schema facts", () => {
  const ok = { success: true, logs: "" };
  const okFacts = {
    ok: true as const,
    path: "x",
    written: true,
    superseded: false,
    facts: {
      version: 2 as const,
      generatedAt: "",
      catalogHash: "0123456789abcdef",
      minPostgres: 15,
      extensions: [],
      tables: [],
    },
  };

  test("an app with okmodel.config.ts runs the facts step before bundling", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-facts-"));
    try {
      await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
      const order: string[] = [];
      let out = "";
      const code = await runBuild({
        rootDir: root,
        write: (t) => (out += t),
        syncAdoptBarrel: async () => [],
        refreshSchemaFacts: async () => {
          order.push("facts");
          return okFacts;
        },
        bundle: async () => {
          order.push("bundle");
          return ok;
        },
      });
      expect(code).toBe(0);
      expect(order).toEqual(["facts", "bundle"]);
      expect(out).toContain("schema facts → .oke/schema-facts.json");
      expect(out).toContain("catalog 0123456789ab");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a schema that throws fails the build, naming the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-facts-bad-"));
    try {
      await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
      const errors: string[] = [];
      const original = console.error;
      console.error = (m: unknown) => void errors.push(String(m));
      let bundled = false;
      try {
        const code = await runBuild({
          rootDir: root,
          write: () => undefined,
          syncAdoptBarrel: async () => [],
          refreshSchemaFacts: async () => ({
            ok: false,
            code: "throws",
            message: "half-typed",
            file: "db/schema.ts",
            keptLastGood: true,
          }),
          bundle: async () => {
            bundled = true;
            return ok;
          },
        });
        expect(code).toBe(1);
      } finally {
        console.error = original;
      }
      expect(bundled).toBe(false);
      expect(errors.join("\n")).toContain("(db/schema.ts): half-typed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an app without okmodel.config.ts never runs the step", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-nofacts-"));
    try {
      let ran = false;
      const code = await runBuild({
        rootDir: root,
        write: () => undefined,
        syncAdoptBarrel: async () => [],
        refreshSchemaFacts: async () => {
          ran = true;
          return okFacts;
        },
        bundle: async () => ok,
      });
      expect(code).toBe(0);
      expect(ran).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("oke build — bundler errors", () => {
  test("a failed Bun.build prints the real message with file and line, never a bare failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-err-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, "src/app.ts"), 'import "./nope-missing.ts";\nexport {};\n');
      const errors: string[] = [];
      const original = console.error;
      console.error = (m: unknown) => void errors.push(String(m));
      try {
        const code = await runBuild({
          rootDir: root,
          entry: join(root, "src/app.ts"),
          outdir: join(root, "dist"),
          write: () => undefined,
          syncAdoptBarrel: async () => [],
          assertDriver: async () => undefined,
        });
        expect(code).toBe(1);
      } finally {
        console.error = original;
      }
      const out = errors.join("\n");
      expect(out).toContain("src/app.ts:1:");
      expect(out).toContain("nope-missing.ts");
      expect(out).not.toBe("Bundle failed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an AggregateError lists every message; warnings are left out", () => {
    const text = formatBundlerErrors(
      new AggregateError(
        [
          {
            message: 'Could not resolve: "pg"',
            level: "error",
            position: { file: "/r/a.ts", line: 3, column: 9 },
          },
          { message: "no position" },
          { message: "just a warning", level: "warning" },
        ],
        "Bundle failed",
      ),
      "/r",
    );
    expect(text).toBe('a.ts:3:9: Could not resolve: "pg"\nno position');
  });

  test("an empty failure still says something", () => {
    expect(formatBundlerErrors([], "/r")).toContain("the bundler failed without a message");
  });

  test("an injected failure with empty logs is not a bare message", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (m: unknown) => void errors.push(String(m));
    try {
      const code = await runBuild({
        rootDir: "/fake/root",
        syncAdoptBarrel: async () => [],
        assertDriver: async () => undefined,
        bundle: async () => ({ success: false, logs: "" }),
      });
      expect(code).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("no message from the bundler");
  });
});

describe("oke build — packages", () => {
  test("server targets keep packages external; edge bundles them and minifies", () => {
    expect(bundleOptions("bun")).toEqual({ packages: "external", minify: false });
    expect(bundleOptions("node")).toEqual({ packages: "external", minify: false });
    expect(bundleOptions("edge")).toEqual({ packages: "bundle", minify: true });
  });

  test("a bare import the app does not install builds on a server target and fails on edge", async () => {
    const root = await mkdtemp(join(tmpdir(), "oke-build-pkg-"));
    try {
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(
        join(root, "src/app.ts"),
        'export const load = () => import("not-installed-optional-peer");\n',
      );
      const base = {
        rootDir: root,
        entry: join(root, "src/app.ts"),
        write: () => undefined,
        syncAdoptBarrel: async () => [] as string[],
        assertDriver: async () => undefined,
      };
      expect(await runBuild({ ...base, target: "bun", outdir: join(root, "d1") })).toBe(0);
      const original = console.error;
      console.error = () => undefined;
      try {
        expect(await runBuild({ ...base, target: "edge", outdir: join(root, "d2") })).toBe(1);
      } finally {
        console.error = original;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("oke build — the app's own apps", () => {
  const keel = join(import.meta.dir, "../../examples/keel");
  const installed = existsSync(join(keel, "node_modules/okmodel"));
  test.skipIf(!installed)(
    "Keel builds on the bun target",
    async () => {
      const outdir = await mkdtemp(join(tmpdir(), "oke-build-keel-"));
      // Keel's schema has an `okeSession()`, so importing it reads the signing key.
      const before = process.env.OKE_CONTEXT_KEY;
      process.env.OKE_CONTEXT_KEY = "keel-build-context-key-0123456789abcdefgh";
      try {
        let out = "";
        const code = await runBuild({ rootDir: keel, outdir, write: (t) => (out += t) });
        expect(code).toBe(0);
        expect(out).toContain("oke build: bun → ");
        expect(existsSync(join(outdir, "app.js"))).toBe(true);
      } finally {
        if (before === undefined) delete process.env.OKE_CONTEXT_KEY;
        else process.env.OKE_CONTEXT_KEY = before;
        await rm(outdir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
