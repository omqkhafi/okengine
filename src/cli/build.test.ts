/**
 * `oke build` regenerates `src/flows/index.ts` before bundling — real
 * before/after proof, not an assumption about the wiring.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBuild } from "./build.ts";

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
      version: 1 as const,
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
