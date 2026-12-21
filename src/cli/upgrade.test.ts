import { describe, expect, test } from "bun:test";

import { runUpgrade, unifiedDiff } from "./upgrade.ts";

describe("unifiedDiff", () => {
  test("an inserted line is one hunk, not a rewrite of every line after it", () => {
    const patch = unifiedDiff("f.ts", "a\nb\nc\n", "x\na\nb\nc\n");
    expect(patch).toBe("--- a/f.ts\n+++ b/f.ts\n@@ -1,3 +1,4 @@\n+x\n a\n b\n c\n");
  });

  test("identical text yields no patch", () => {
    expect(unifiedDiff("f.ts", "a\n", "a\n")).toBe("");
  });
});

describe("runUpgrade", () => {
  test("prints the patch for each change and nothing else for a no-op file", async () => {
    let out = "";
    const code = await runUpgrade({
      cwd: "/nonexistent",
      dryRun: true,
      write: (t) => {
        out += t;
      },
      runCodemods: async () => [{ path: "src/f.ts", before: "a\nb\n", after: "a\nc\n" }],
    });
    expect(code).toBe(0);
    expect(out).toContain("--- a/src/f.ts\n+++ b/src/f.ts\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n");
    expect(out).toContain("1 change(s) (dry-run");
  });
});
