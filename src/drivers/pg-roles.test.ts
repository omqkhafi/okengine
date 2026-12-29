/** Names, URL variables and the refusal rule of the five database roles. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  appRoleRefusal,
  devRoleUrls,
  isPostgresUrl,
  OKE_DB_ROLES,
  OKE_DB_URL_ENV,
  readLoginRole,
  urlAs,
  type LoginRole,
} from "./pg-roles.ts";

const login = (over: Partial<LoginRole>): LoginRole => ({
  name: "x",
  superuser: false,
  bypassRls: false,
  ownsTables: false,
  canCreate: false,
  ...over,
});

describe("the five roles", () => {
  test("names and URL variables", () => {
    expect(OKE_DB_ROLES).toEqual({
      migrate: "oke_migrate",
      app: "oke_app",
      console: "oke_console",
      vault: "oke_vault",
      viewer: "oke_viewer",
    });
    expect(OKE_DB_URL_ENV).toEqual({
      migrate: "MIGRATE_DATABASE_URL",
      app: "DATABASE_URL",
      console: "CONSOLE_DATABASE_URL",
      vault: "VAULT_DATABASE_URL",
      viewer: "VIEWER_DATABASE_URL",
    });
  });

  test("the starter templates declare them in okmodel.config", async () => {
    const saved = { ...process.env };
    process.env.DATABASE_URL = "postgres://localhost/app";
    try {
      for (const id of ["blank", "shorter"]) {
        const path = join(
          import.meta.dir,
          `../../packages/create-oke/templates/${id}/okmodel.config.ts`,
        );
        const config = (await import(path)).default as {
          database: string;
          roles: Record<string, Record<string, unknown>>;
        };
        expect(config.roles.migration).toMatchObject({
          name: "oke_migrate",
          env: "MIGRATE_DATABASE_URL",
        });
        expect(config.roles.app).toMatchObject({ name: "oke_app", env: "DATABASE_URL" });
        expect(config.roles.console).toMatchObject({
          name: "oke_console",
          env: "CONSOLE_DATABASE_URL",
          memberOf: [{ role: "app", inherit: false }],
        });
        expect(config.roles.reporting).toEqual({ name: "oke_viewer", env: "VIEWER_DATABASE_URL" });
        // The console role is a plain login: nothing here gives it DDL.
        expect(Object.keys(config.roles.console!).sort()).toEqual(["env", "memberOf", "name"]);
        // Nothing is a member of the vault role, and it is a member of nothing.
        expect(config.roles.vault).toEqual({ name: "oke_vault", env: "VAULT_DATABASE_URL" });
      }
    } finally {
      process.env.DATABASE_URL = saved.DATABASE_URL;
      if (saved.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
    }
  });
});

describe("appRoleRefusal", () => {
  test("a superuser, BYPASSRLS or the owner is refused; the app login is not", () => {
    expect(appRoleRefusal(login({ superuser: true }))).toBe("a superuser");
    expect(appRoleRefusal(login({ bypassRls: true }))).toBe("a role with BYPASSRLS");
    expect(appRoleRefusal(login({ ownsTables: true }))).toBe("the owner of the tables");
    expect(appRoleRefusal(login({ canCreate: true }))).toBeUndefined();
    expect(appRoleRefusal(login({}))).toBeUndefined();
  });
});

describe("URLs", () => {
  test("urlAs keeps host, port and database", () => {
    const url = urlAs(
      "postgres://oke:secret@127.0.0.1:5433/mydb?sslmode=disable",
      "oke_app",
      "pw-1",
    );
    expect(url).toBe("postgres://oke_app:pw-1@127.0.0.1:5433/mydb?sslmode=disable");
  });

  test("devRoleUrls gives the five roles distinct long dev passwords", () => {
    const urls = devRoleUrls("postgres://oke:secret@127.0.0.1:5433/mydb");
    expect(Object.keys(urls).sort()).toEqual([
      "CONSOLE_DATABASE_URL",
      "DATABASE_URL",
      "MIGRATE_DATABASE_URL",
      "VAULT_DATABASE_URL",
      "VIEWER_DATABASE_URL",
    ]);
    expect(new URL(urls.DATABASE_URL).username).toBe("oke_app");
    expect(new URL(urls.MIGRATE_DATABASE_URL).username).toBe("oke_migrate");
    expect(new URL(urls.CONSOLE_DATABASE_URL).username).toBe("oke_console");
    expect(new URL(urls.VAULT_DATABASE_URL).username).toBe("oke_vault");
    const passwords = Object.values(urls).map((u) => new URL(u).password);
    expect(new URL(urls.VIEWER_DATABASE_URL).username).toBe("oke_viewer");
    expect(new Set(passwords).size).toBe(5);
    for (const password of passwords) expect(password.length).toBeGreaterThanOrEqual(16);
    for (const url of Object.values(urls)) expect(url).toContain("127.0.0.1:5433/mydb");
  });

  test("isPostgresUrl", () => {
    expect(isPostgresUrl("postgres://h/db")).toBe(true);
    expect(isPostgresUrl("postgresql://h/db")).toBe(true);
    expect(isPostgresUrl("memory://")).toBe(false);
    expect(isPostgresUrl(".oke/pgdata")).toBe(false);
  });
});

describe("readLoginRole", () => {
  test("maps the catalog row", async () => {
    const result = await readLoginRole({
      unsafe: async () => [
        {
          name: "oke_console",
          superuser: false,
          bypass_rls: true,
          owns_tables: false,
          can_create: false,
        },
      ],
    });
    expect(result).toEqual({
      name: "oke_console",
      superuser: false,
      bypassRls: true,
      ownsTables: false,
      canCreate: false,
    });
  });

  test("a catalog with no row for current_user is an error", async () => {
    await expect(readLoginRole({ unsafe: async () => [] })).rejects.toThrow("current_user");
  });
});
