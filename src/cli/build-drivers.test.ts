/**
 * `oke build` — the selected OKModel adapter and its driver package.
 */

import { describe, expect, test } from "bun:test";

import { defineConfig } from "../config/index.ts";
import { OkeError } from "../kernel/errors.ts";
import { assertSelectedDriverInstalled, selectedDbDriver } from "./build-drivers.ts";
import { runBuild } from "./build.ts";

const missing = () => false;

describe("selectedDbDriver", () => {
  test("db.driver wins; PGlite in prod selects pglite; otherwise bun", () => {
    expect(selectedDbDriver(defineConfig({ db: { driver: "pg" } }))).toBe("pg");
    expect(selectedDbDriver(defineConfig({}))).toBe("bun");
    expect(
      selectedDbDriver(defineConfig({ drivers: { store: { sql: { prod: "pglite" } } } })),
    ).toBe("pglite");
    expect(selectedDbDriver(defineConfig({ drivers: { store: { sql: { dev: "pglite" } } } }))).toBe(
      "bun",
    );
  });
});

describe("assertSelectedDriverInstalled", () => {
  test("a selected driver that is not installed fails with OKE1904 naming the package and `bun add`", () => {
    for (const [driver, pkg] of [
      ["pg", "pg"],
      ["postgresjs", "postgres"],
      ["neon", "@neondatabase/serverless"],
      ["pglite", "@electric-sql/pglite"],
    ] as const) {
      let caught: unknown;
      try {
        assertSelectedDriverInstalled(defineConfig({ db: { driver } }), "/app", missing);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OkeError);
      expect((caught as OkeError).code).toBe(1904);
      expect((caught as OkeError).message).toContain(`bun add ${pkg}`);
      expect((caught as OkeError).message).toContain(`"${driver}"`);
    }
  });

  test("an installed driver, and the default `bun` adapter, pass", () => {
    expect(() =>
      assertSelectedDriverInstalled(defineConfig({ db: { driver: "pg" } }), "/app", () => true),
    ).not.toThrow();
    expect(() => assertSelectedDriverInstalled(defineConfig({}), "/app", missing)).not.toThrow();
  });

  test("an unselected optional driver never fails the build", () => {
    const asked: string[] = [];
    assertSelectedDriverInstalled(defineConfig({ db: { driver: "bun" } }), "/app", (pkg) => {
      asked.push(pkg);
      return false;
    });
    expect(asked).toEqual([]);
  });
});

describe("oke build — missing selected driver", () => {
  test("the build stops before bundling and prints the OKE error", async () => {
    let bundled = false;
    const errors: string[] = [];
    const original = console.error;
    console.error = (m: unknown) => void errors.push(String(m));
    try {
      const code = await runBuild({
        rootDir: "/fake",
        write: () => undefined,
        syncAdoptBarrel: async () => [],
        assertDriver: async () =>
          assertSelectedDriverInstalled(defineConfig({ db: { driver: "pg" } }), "/fake", missing),
        bundle: async () => {
          bundled = true;
          return { success: true, logs: "" };
        },
      });
      expect(code).toBe(1);
    } finally {
      console.error = original;
    }
    expect(bundled).toBe(false);
    expect(errors.join("\n")).toContain("OKE1904");
    expect(errors.join("\n")).toContain("bun add pg");
  });
});
