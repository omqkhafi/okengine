import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevSchemaGate } from "./schema-gate.ts";

describe("dev schema gate", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function project(push: () => Promise<boolean>) {
    const cwd = await mkdtemp(join(tmpdir(), "oke-schema-gate-"));
    dirs.push(cwd);
    await Bun.write(join(cwd, "src/db/schema.ts"), "export const a = 1;\n");
    await Bun.write(join(cwd, "src/flows/route.ts"), "export const r = 1;\n");
    const gate = createDevSchemaGate({
      cwd,
      touches: (path) => path.startsWith("src/db/"),
      push,
    });
    await gate.settled();
    return { cwd, gate };
  }

  test("pushes once for a changed schema file, however many ask", async () => {
    let pushes = 0;
    const { cwd, gate } = await project(async () => {
      pushes++;
      await Bun.sleep(20);
      return true;
    });

    await gate.ensure();
    await Bun.write(join(cwd, "src/flows/route.ts"), "export const r = 2;\n");
    await gate.ensure();
    expect(pushes).toBe(0);

    await Bun.write(join(cwd, "src/db/tables/users.ts"), "export const u = 1;\n");
    await Promise.all([gate.ensure(), gate.ensure()]);
    expect(pushes).toBe(1);
  });

  test("a failed push is tried again on the next ask", async () => {
    let pushes = 0;
    const { cwd, gate } = await project(async () => ++pushes > 1);

    await Bun.write(join(cwd, "src/db/schema.ts"), "export const a = 2;\n");
    await gate.ensure();
    await gate.ensure();
    await gate.ensure();
    expect(pushes).toBe(2);
  });
});
