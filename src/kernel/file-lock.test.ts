import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withFileLock } from "./file-lock.ts";

test("a SIGKILLed holder does not leave the lock held", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oke-file-lock-"));
  const path = join(dir, "rows.json");
  const ready = join(dir, "ready");
  const child = Bun.spawn({
    cmd: [
      "bun",
      "-e",
      `import { withFileLock } from ${JSON.stringify(join(import.meta.dir, "file-lock.ts"))};
       await withFileLock(${JSON.stringify(path)}, "child", async () => {
         await Bun.write(${JSON.stringify(ready)}, "");
         await Bun.sleep(60_000);
       });`,
    ],
    stderr: "inherit",
  });
  try {
    while (!(await Bun.file(ready).exists())) {
      expect(child.exitCode).toBeNull();
      await Bun.sleep(5);
    }
    let entered = false;
    const waiting = withFileLock(path, "parent", async () => {
      entered = true;
    });
    await Bun.sleep(50);
    expect(entered).toBe(false);

    child.kill(9);
    await child.exited;
    await waiting;
    expect(entered).toBe(true);
  } finally {
    child.kill(9);
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
});
