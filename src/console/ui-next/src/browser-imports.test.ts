/**
 * The browser gets no server code. The production build drops an unused server
 * import, so only the dev server shows one: the page that reaches it crashes.
 */

import { expect, test } from "bun:test";

import { valueImports } from "../test-helpers.ts";

test("no value import from main.tsx reaches a runtime module", () => {
  const { files, runtimeModules } = valueImports("src/main.tsx");
  // The walk got past the lazy pages, into the engine modules the UI shares.
  expect(files.has("src/elements/gate/permissions.ts")).toBe(true);
  expect(runtimeModules.map((chain) => chain.join(" -> "))).toEqual([]);
});
