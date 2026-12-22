/**
 * Mode-switch schema sync pipeline — ensure → push, no data copy.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigEnv } from "../config/index.ts";
import { syncDevSchema } from "./dev-schema-sync.ts";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "oke-sync-"));
  dirs.push(dir);
  return dir;
}

describe("syncDevSchema", () => {
  test("pushes with the env", async () => {
    const dir = await tempDir();
    const calls: { cwd: string; env: ConfigEnv }[] = [];
    const result = await syncDevSchema(dir, "test", {
      write: () => {},
      pushFn: async (cwd, env) => {
        calls.push({ cwd, env });
        return 0;
      },
    });
    expect(result.pushed).toBe(true);
    expect(calls).toEqual([{ cwd: dir, env: "test" }]);
  });

  test("an app not on OKModel has nothing to push", async () => {
    const dir = await tempDir();
    const result = await syncDevSchema(dir, "test", { write: () => {} });
    expect(result).toEqual({ env: "test", pushed: false, code: 0 });
  });

  test("push failure surfaces code without throwing", async () => {
    const dir = await tempDir();
    const result = await syncDevSchema(dir, "test", {
      write: () => {},
      pushFn: async () => 1,
    });
    expect(result.pushed).toBe(false);
    expect(result.code).toBe(1);
  });
});
