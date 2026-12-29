/** `oke doctor`: the database URLs and the role each connects as. */
import { describe, expect, test } from "bun:test";

import type { LoginRole } from "../drivers/pg-roles.ts";
import { runDoctor } from "./doctor.ts";
import { rolesReport } from "./doctor-roles.ts";

const logins: Record<string, LoginRole> = {
  "postgres://app/db": {
    name: "oke_app",
    superuser: false,
    bypassRls: false,
    ownsTables: false,
    canCreate: false,
  },
  "postgres://mig/db": {
    name: "oke_migrate",
    superuser: false,
    bypassRls: false,
    ownsTables: true,
    canCreate: true,
  },
  "postgres://con/db": {
    name: "oke_console",
    superuser: false,
    bypassRls: false,
    ownsTables: false,
    canCreate: false,
  },
  "postgres://view/db": {
    name: "oke_viewer",
    superuser: false,
    bypassRls: false,
    ownsTables: false,
    canCreate: false,
  },
  "postgres://root/db": {
    name: "postgres",
    superuser: true,
    bypassRls: true,
    ownsTables: true,
    canCreate: true,
  },
};
const probe = async (url: string): Promise<LoginRole> => {
  const found = logins[url];
  if (found === undefined) throw new Error("connection refused");
  return found;
};
const reader = (env: Record<string, string>) => (name: string) => env[name];

describe("rolesReport", () => {
  test("reports schema oke owned by another login than the migration role", async () => {
    const env = reader({
      DATABASE_URL: "postgres://app/db",
      MIGRATE_DATABASE_URL: "postgres://mig/db",
      CONSOLE_DATABASE_URL: "postgres://con/db",
      VIEWER_DATABASE_URL: "postgres://view/db",
    });
    const owned = async (owner: string | undefined) =>
      (await rolesReport({ env, probe, schemaOwnerProbe: async () => owner }))?.findings
        .map((f) => f.message)
        .filter((message) => message.startsWith("schema oke "));
    expect(await owned("oke_app")).toEqual([
      expect.stringContaining("alter schema oke owner to oke_migrate"),
    ]);
    expect(await owned("oke_migrate")).toEqual([]);
    expect(await owned(undefined)).toEqual([]);
  });

  test("reports each URL and the role it connects as", async () => {
    const report = await rolesReport({
      env: reader({
        DATABASE_URL: "postgres://app/db",
        MIGRATE_DATABASE_URL: "postgres://mig/db",
        CONSOLE_DATABASE_URL: "postgres://con/db",
        VIEWER_DATABASE_URL: "postgres://view/db",
      }),
      probe,
    });
    expect(report?.findings).toEqual([]);
    expect(report?.lines).toEqual([
      "DATABASE_URL          connects as oke_app",
      "MIGRATE_DATABASE_URL  connects as oke_migrate (owns tables · can run DDL)",
      "CONSOLE_DATABASE_URL  connects as oke_console",
      "VIEWER_DATABASE_URL   connects as oke_viewer",
    ]);
  });

  test("the built-in vault needs VAULT_DATABASE_URL, and only then", async () => {
    const env = reader({
      DATABASE_URL: "postgres://app/db",
      MIGRATE_DATABASE_URL: "postgres://mig/db",
      CONSOLE_DATABASE_URL: "postgres://con/db",
      VIEWER_DATABASE_URL: "postgres://view/db",
    });
    const report = await rolesReport({ env, probe, builtinVault: true });
    expect(report?.lines.at(-1)).toBe("VAULT_DATABASE_URL    not set");
    expect(report?.findings).toHaveLength(1);
    expect(report?.findings[0]?.severity).toBe("error");
    expect(report?.findings[0]?.message).toContain("OKE1121");
    expect(report?.findings[0]?.message).toContain("oke_vault");
    expect((await rolesReport({ env, probe }))?.lines).toHaveLength(4);
  });

  test("without CONSOLE_DATABASE_URL: the Console does not start, and how to set it", async () => {
    const report = await rolesReport({
      env: reader({ DATABASE_URL: "postgres://app/db", MIGRATE_DATABASE_URL: "postgres://mig/db" }),
      probe,
    });
    expect(report?.lines.at(-2)).toBe("CONSOLE_DATABASE_URL  not set");
    expect(report?.lines.at(-1)).toBe("VIEWER_DATABASE_URL   not set");
    expect(report?.findings.find((f) => f.message.startsWith("VIEWER_"))?.message).toContain(
      "OKE1125",
    );
    const finding = report?.findings.find((f) => f.message.startsWith("CONSOLE_DATABASE_URL"));
    expect(finding?.severity).toBe("warn");
    expect(finding?.message).toContain("the Console will not start (OKE1117)");
    expect(finding?.message).toContain("oke_console");
    expect(finding?.message).toContain("okm roles apply");
  });

  test("BYPASSRLS or an inherited app role on the console, and a viewer that writes, are errors", async () => {
    const report = await rolesReport({
      env: reader({
        DATABASE_URL: "postgres://app/db",
        MIGRATE_DATABASE_URL: "postgres://mig/db",
        CONSOLE_DATABASE_URL: "postgres://old-con/db",
        VIEWER_DATABASE_URL: "postgres://view/db",
      }),
      probe: async (url) =>
        url === "postgres://old-con/db"
          ? { ...(await probe("postgres://con/db")), bypassRls: true }
          : probe(url),
      reachProbe: async (url) =>
        url === "postgres://view/db"
          ? { memberOf: ["oke_app"], inherits: [], canWrite: true }
          : { memberOf: ["oke_app"], inherits: ["oke_app"], canWrite: true },
    });
    expect(report?.findings.map((f) => f.severity)).toEqual(["error", "error", "error", "error"]);
    const messages = report?.findings.map((f) => f.message).join("\n");
    expect(messages).toContain("alter role oke_console nobypassrls");
    expect(messages).toContain("oke_console inherits oke_app");
    expect(messages).toContain("oke_viewer can write");
    expect(messages).toContain("oke_viewer is a member of oke_app");
  });

  test("a superuser DATABASE_URL is an error that says which URL to set", async () => {
    const report = await rolesReport({
      env: reader({
        DATABASE_URL: "postgres://root/db",
        MIGRATE_DATABASE_URL: "postgres://mig/db",
        CONSOLE_DATABASE_URL: "postgres://con/db",
      }),
      probe,
    });
    const finding = report?.findings.find((f) => f.severity === "error");
    expect(finding?.message).toContain("DATABASE_URL connects as postgres, a superuser");
    expect(finding?.message).toContain("oke_app");
    expect(finding?.message).toContain("OKE1114");
  });

  test("a missing MIGRATE_DATABASE_URL is a warning", async () => {
    const report = await rolesReport({
      env: reader({ DATABASE_URL: "postgres://app/db", CONSOLE_DATABASE_URL: "postgres://con/db" }),
      probe,
    });
    expect(report?.findings.map((f) => f.message).join("\n")).toContain(
      "MIGRATE_DATABASE_URL is not set",
    );
  });

  test("an unreachable URL is reported, not thrown", async () => {
    const report = await rolesReport({
      env: reader({ DATABASE_URL: "postgres://down/db" }),
      probe,
    });
    expect(report?.lines[0]).toBe("DATABASE_URL          unreachable (connection refused)");
  });

  test("an app without a postgres DATABASE_URL has no roles to report", async () => {
    expect(await rolesReport({ env: reader({}), probe })).toBeUndefined();
    expect(
      await rolesReport({ env: reader({ DATABASE_URL: "memory://" }), probe }),
    ).toBeUndefined();
  });
});

describe("oke doctor", () => {
  test("prints the three URLs and the role of each, and fails on a superuser DATABASE_URL", async () => {
    let out = "";
    const run = await runDoctor({
      cwd: "/nonexistent",
      env: reader({
        DATABASE_URL: "postgres://root/db",
        MIGRATE_DATABASE_URL: "postgres://mig/db",
        NODE_ENV: "production",
      }),
      loginProbe: probe,
      detectRealtimeMetrics: async () => null,
      isPortInUse: async () => false,
      write: (t: string) => void (out += t),
      writeErr: () => {},
      secrets: [],
    } as never);
    expect(run.code).not.toBe(0);
    expect(out).toContain(
      "DATABASE_URL          connects as postgres (superuser · BYPASSRLS · owns tables · can run DDL)",
    );
    expect(out).toContain("MIGRATE_DATABASE_URL  connects as oke_migrate");
    expect(out).toContain("CONSOLE_DATABASE_URL  not set");
    expect(out).toContain("db_role");
  });
});
