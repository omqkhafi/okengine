/**
 * The runtime refuses a `DATABASE_URL` that is not the app login (OKE1114).
 * A fake probe stands in for the catalog read; the real one is in
 * `src/kernel/store-roles.postgres.test.ts`.
 */
import { describe, expect, test } from "bun:test";

import type { LoginRole } from "../../drivers/pg-roles.ts";
import type { SqlConnection, SqlDriver } from "../../drivers/types.ts";
import { assertAppLogin, createAppLoginGuard } from "./app-role.ts";
import { createStoreRuntime } from "./runtime.ts";
import { sql as declareSql } from "./declare.ts";

const login = (over: Partial<LoginRole> = {}): LoginRole => ({
  name: "oke_app",
  superuser: false,
  bypassRls: false,
  ownsTables: false,
  canCreate: false,
  ...over,
});

const URL = "postgres://x@localhost/db";

async function refused(over: Partial<LoginRole>): Promise<Error & { code?: number }> {
  try {
    await assertAppLogin(URL, async () => login(over));
  } catch (error) {
    return error as Error & { code?: number };
  }
  throw new Error("expected a refusal");
}

describe("assertAppLogin", () => {
  test("accepts the app login", async () => {
    await assertAppLogin(URL, async () => login());
  });

  test.each([
    [{ name: "postgres", superuser: true }, "a superuser"],
    [{ name: "console", bypassRls: true }, "a role with BYPASSRLS"],
    [{ name: "oke_migrate", ownsTables: true }, "the owner of the tables"],
  ] as const)("refuses %j", async (over, reason) => {
    const error = await refused(over);
    expect(error.name).toBe("OkeError");
    expect(error.code).toBe(1114);
    // Names the URL to set, the login it found, and where the other roles go.
    expect(error.message).toContain("DATABASE_URL");
    expect(error.message).toContain(over.name);
    expect(error.message).toContain(reason);
    expect(error.message).toContain("oke_app");
    expect(error.message).toContain("oke_migrate");
    expect(error.message).toContain("oke_console");
  });

  test("leaves a URL that is not postgres alone", async () => {
    await assertAppLogin("memory://", async () => {
      throw new Error("must not probe");
    });
  });
});

describe("createAppLoginGuard", () => {
  test("probes a URL once, and a refusal stays", async () => {
    let probes = 0;
    const guard = createAppLoginGuard(async () => {
      probes++;
      return login({ superuser: true });
    });
    await expect(guard(URL)).rejects.toMatchObject({ code: 1114 });
    await expect(guard(URL)).rejects.toMatchObject({ code: 1114 });
    expect(probes).toBe(1);
  });

  test("a probe that fails (server down) is tried again", async () => {
    let probes = 0;
    const guard = createAppLoginGuard(async () => {
      probes++;
      if (probes === 1) throw new Error("connection refused");
      return login();
    });
    await expect(guard(URL)).rejects.toThrow("connection refused");
    await guard(URL);
    expect(probes).toBe(2);
  });
});

function fakeDriver(opened: string[]): SqlDriver {
  const conn: SqlConnection = {
    driverId: "postgres",
    role: "primary",
    async query() {
      return [];
    },
    async exec() {
      return { changes: 0 };
    },
    async close() {},
  };
  return {
    id: "postgres",
    async connect(options?: { url?: string }) {
      opened.push(options?.url ?? "");
      return conn;
    },
  } as unknown as SqlDriver;
}

describe("store runtime with appRole", () => {
  const open = async (probe: () => Promise<LoginRole>, opened: string[]) => {
    const runtime = createStoreRuntime({
      drivers: { sql: fakeDriver(opened) },
      sql: { main: { name: "main", primary: { url: URL } } },
      appRole: { probe },
    });
    runtime.register(declareSql("main"));
    return runtime.openRef("sql:main", { effects: { reads: ["sql:main"] } });
  };

  test("refuses a superuser DATABASE_URL before any connection serves a flow", async () => {
    const opened: string[] = [];
    await expect(open(async () => login({ superuser: true }), opened)).rejects.toMatchObject({
      code: 1114,
    });
    expect(opened).toEqual([]);
  });

  test("opens the app login", async () => {
    const opened: string[] = [];
    await open(async () => login(), opened);
    expect(opened).toEqual([URL]);
  });

  test("without appRole nothing is checked (tests, PGlite)", async () => {
    const opened: string[] = [];
    const runtime = createStoreRuntime({
      drivers: { sql: fakeDriver(opened) },
      sql: { main: { name: "main", primary: { url: URL } } },
    });
    runtime.register(declareSql("main"));
    await runtime.openRef("sql:main", { effects: { reads: ["sql:main"] } });
    expect(opened).toEqual([URL]);
  });
});
