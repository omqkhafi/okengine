/**
 * Driver map resolution — including `dev` → prod fallback.
 */

import { describe, expect, test } from "bun:test";
import { resolveDomainDdlMode, resolveDriverId } from "./index.ts";

describe("resolveDomainDdlMode", () => {
  test("test and dev create missing tables; prod never does", () => {
    expect(resolveDomainDdlMode("test")).toBe("ensure");
    expect(resolveDomainDdlMode("dev")).toBe("ensure");
    expect(resolveDomainDdlMode("prod")).toBe("off");
  });
});

describe("resolveDriverId", () => {
  test("reads the named env key", () => {
    expect(resolveDriverId({ dev: "postgres", prod: "postgres" }, "dev")).toBe("postgres");
    expect(resolveDriverId({ dev: "postgres", prod: "postgres" }, "prod")).toBe("postgres");
  });

  test("without defaults, cascade is env → dev → prod → test", () => {
    expect(resolveDriverId({ prod: "postgres" }, "dev")).toBe("postgres");
    expect(resolveDriverId({ test: "pglite" }, "dev")).toBe("pglite");
  });

  test("bare string expands to all envs", () => {
    expect(resolveDriverId("redis", "dev")).toBe("redis");
    expect(resolveDriverId("redis", "test")).toBe("redis");
    expect(resolveDriverId("redis", "prod")).toBe("redis");
  });
});
