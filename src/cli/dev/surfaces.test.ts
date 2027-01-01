/**
 * An app that fails to start: `oke dev` keeps the reason in the Console state, and
 * the Access page says so instead of "no sign-in".
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createConsoleState } from "../../console/server/state.ts";
import { startDevSurfaces } from "./surfaces.ts";

let dir: string | undefined;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  delete process.env.OKE_SURFACES_TEST_SECRET;
});

describe("startDevSurfaces", () => {
  test("keeps why the app failed to start, without a secret or a URL password", async () => {
    dir = await mkdtemp(join(tmpdir(), "oke-surfaces-"));
    const entry = join(dir, "app.ts");
    process.env.OKE_SURFACES_TEST_SECRET = "s3cret-from-env";
    await Bun.write(
      entry,
      `throw new Error("cannot reach postgres://app:hunter22@db:5432/app and redis://:hunter33@cache:6379 with password=hunter44 s3cret-from-env");`,
    );
    const state = createConsoleState({ cwd: dir });
    const lines: string[] = [];
    const done = await startDevSurfaces({
      servers: {
        startApp: async () => ({ port: 1, stop: async () => {} }),
        serveConsole: async () => ({ console: { state }, port: 2, stop: () => {} }),
        serveMcpSurface: async () => ({ port: 3, url: "", stop: () => {} }),
        serveDocsMcpSurface: async () => ({ port: 4, url: "", stop: () => {} }),
      } as unknown as Parameters<typeof startDevSurfaces>[0]["servers"],
      state: {} as Parameters<typeof startDevSurfaces>[0]["state"],
      repaintBoard: () => {},
      env: {},
      plan: { entry } as Parameters<typeof startDevSurfaces>[0]["plan"],
      cwd: dir,
      write: (text) => lines.push(text),
      appPort: 1,
      consolePort: 2,
      mcpPort: 3,
      docsMcpPort: 4,
    });
    expect(done.attachedHost).toBeNull();

    const access = await state.listAccess();
    expect(access.appError).toContain("cannot reach");
    for (const secret of ["hunter22", "hunter33", "hunter44", "s3cret-from-env"]) {
      expect(access.appError).not.toContain(secret);
    }
  });
});
