import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DOCKERIGNORE_PATTERNS, ensureDockerignore } from "./dockerignore.ts";
import { deriveInfrastructure, writeDerivedFiles } from "./derive.ts";

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "oke-dockerignore-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const lines = async (dir: string): Promise<readonly string[]> =>
  (await Bun.file(join(dir, ".dockerignore")).text()).split("\n");

describe(".dockerignore", () => {
  test("derived files put it in the build context, beside docker/", () =>
    withDir(async (dir) => {
      const derived = deriveInfrastructure({ images: { "store.sql": "postgres:18-alpine" } });
      await writeDerivedFiles(derived, join(dir, "docker"));
      for (const pattern of ["**/.env*", "!**/.env.example", "**/.git", "**/.oke"]) {
        expect(await lines(dir)).toContain(pattern);
      }
      expect(await lines(dir)).toContain("**/node_modules");
    }));

  test("keeps the user's lines and is written once", () =>
    withDir(async (dir) => {
      await Bun.write(join(dir, ".dockerignore"), "*.pem");
      await ensureDockerignore(dir);
      const first = await Bun.file(join(dir, ".dockerignore")).text();
      expect(first.startsWith("*.pem\n")).toBe(true);
      await ensureDockerignore(dir);
      expect(await Bun.file(join(dir, ".dockerignore")).text()).toBe(first);
    }));

  test("comes after a ! rule that would let a secret back in", () =>
    withDir(async (dir) => {
      await ensureDockerignore(dir);
      const path = join(dir, ".dockerignore");
      await Bun.write(path, `${await Bun.file(path).text()}!.env.local\n`);
      await ensureDockerignore(dir);
      const all = await lines(dir);
      expect(all.lastIndexOf("**/.env*")).toBeGreaterThan(all.indexOf("!.env.local"));
    }));

  test.each(["blank", "shorter"])("the %s starter ships the same patterns", async (starter) => {
    const dir = resolve(import.meta.dir, "../../packages/create-oke/templates", starter);
    const shipped = (await lines(dir)).filter((line) => line !== "" && !line.startsWith("#"));
    expect(shipped).toEqual([...DOCKERIGNORE_PATTERNS]);
  });
});
