import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RefreshFactsResult } from "../schema-facts/run.ts";
import { createDevSchemaFacts } from "./dev-schema-facts.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-dev-facts-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const good = (path: string): RefreshFactsResult => ({
  ok: true,
  path: "x",
  written: true,
  superseded: false,
  facts: {
    version: 1,
    generatedAt: "",
    source: { path, export: "s" },
    catalogHash: "h",
    minPostgres: 15,
    extensions: [],
    tables: [],
  },
});

describe("oke dev — schema facts", () => {
  test("an app without okmodel.config.ts does nothing", async () => {
    let runs = 0;
    const dev = createDevSchemaFacts(
      root,
      () => undefined,
      async () => (runs++, good("db/schema.ts")),
    );
    await dev.refresh();
    expect(dev.enabled).toBe(false);
    expect(dev.touches("db/schema.ts")).toBe(false);
    expect(runs).toBe(0);
  });

  test("runs on a schema change, not on an unrelated one, once the module is known", async () => {
    await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
    const dev = createDevSchemaFacts(
      root,
      () => undefined,
      async () => good("db/schema.ts"),
    );
    expect(dev.touches("src/flows/a.ts")).toBe(true); // module unknown: any change may matter
    await dev.refresh();
    expect(dev.touches("db/schema.ts")).toBe(true);
    expect(dev.touches("db/tables/notes.ts")).toBe(true);
    expect(dev.touches("src/flows/a.ts")).toBe(false);
    expect(dev.extraWatchDir()).toBe(join(root, "db"));
  });

  test("a module directly in src/ counts as that one file", async () => {
    await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
    const dev = createDevSchemaFacts(
      root,
      () => undefined,
      async () => good("src/schema.ts"),
    );
    await dev.refresh();
    expect(dev.touches("src/schema.ts")).toBe(true);
    expect(dev.touches("src/flows/a.ts")).toBe(false);
    expect(dev.extraWatchDir()).toBeUndefined();
  });

  test("a throwing module is reported once with its file; the same error is not repeated", async () => {
    await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
    const lines: string[] = [];
    const bad: RefreshFactsResult = {
      ok: false,
      code: "throws",
      message: "half-typed",
      file: "db/schema.ts",
      keptLastGood: true,
    };
    const dev = createDevSchemaFacts(
      root,
      (l) => lines.push(l),
      async () => bad,
    );
    await dev.refresh();
    await dev.refresh();
    expect(lines).toEqual(["schema facts: db/schema.ts: half-typed (keeping the last good facts)"]);
  });

  test("a superseded run is silent", async () => {
    await writeFile(join(root, "okmodel.config.ts"), "export default {};\n");
    const lines: string[] = [];
    const dev = createDevSchemaFacts(
      root,
      (l) => lines.push(l),
      async () => ({
        ok: false,
        code: "superseded",
        message: "a newer run started",
        keptLastGood: true,
      }),
    );
    await dev.refresh();
    expect(lines).toEqual([]);
  });
});
