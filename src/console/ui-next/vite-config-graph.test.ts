/**
 * Vite bundles `vite.config.ts` and its static imports into one chunk under
 * `node_modules/.vite-temp`. A module there that finds a file beside itself
 * (`import.meta.dir`, `lazyRequire`) looks beside the chunk and fails.
 */

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { valueImports } from "./test-helpers.ts";

test("the Vite config bundles no module that finds files beside itself", () => {
  const { files } = valueImports("vite.config.ts");
  expect(files.has("src/console/ui-next/vite-console-kernel-plugin.ts")).toBe(true);
  const root = new URL("../../../", import.meta.url);
  const located = [...files].filter(([file]) => {
    const source = readFileSync(new URL(file, root), "utf8");
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
    return /\bimport\.meta\.(?:dir|require)\b|\blazyRequire\b/.test(code);
  });
  expect(located.map(([, chain]) => chain.join(" -> "))).toEqual([]);
});
