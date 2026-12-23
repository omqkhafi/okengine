/** `oke dev` makes the three roles through the app's own `okm roles apply`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OkmChild, OkmSpawn } from "./okm.ts";
import { hasOkModelConfig, provisionDevRolesIntoStack } from "./roles.ts";

const repoNodeModules = new URL("../../../node_modules", import.meta.url).pathname;
const ADMIN = "postgres://oke:adminpw@127.0.0.1:5433/oke";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-roles-unit-"));
  await mkdir(join(root, "node_modules"), { recursive: true }).catch(() => undefined);
  await rm(join(root, "node_modules"), { recursive: true, force: true });
  await symlink(repoNodeModules, join(root, "node_modules"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A fake `okm` that records its call and answers with `envelope`. */
function fakeOkm(
  envelope: object,
  calls: { args: readonly string[]; env: Record<string, string> }[],
): OkmSpawn {
  return (_script, args, options): OkmChild => {
    calls.push({ args, env: options.env });
    return {
      exited: Promise.resolve({ exit: 0, stdout: JSON.stringify(envelope), stderr: "" }),
      kill() {},
    };
  };
}

const ok = {
  schema: "okm.cli/1",
  command: "roles apply",
  okmVersion: "0.12.3",
  ok: true,
  exit: 0,
  data: { text: "created oke_migrate\ncreated oke_app\ncreated oke_console" },
  errors: [],
  warnings: [],
};

describe("provisionDevRolesIntoStack", () => {
  test("runs `okm roles apply` as the admin with the three dev role URLs; the stack is left alone when it fails", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), "export default {};\n");
    await Bun.write(
      join(root, ".env.local"),
      `OKE_STORE_SQL_URL=${ADMIN}\nDATABASE_URL=${ADMIN}\nKEEP=1\n`,
    );
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    const stackEnv: Record<string, string> = { OKE_STORE_SQL_URL: ADMIN, DATABASE_URL: ADMIN };
    // The admin GRANT CREATE ON DATABASE needs a server; point it at nothing so only the okm call is checked.
    const result = await provisionDevRolesIntoStack({
      cwd: root,
      stackEnv,
      spawn: fakeOkm(ok, calls),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      "roles",
      "apply",
      "--admin-env",
      "OKE_ADMIN_DATABASE_URL",
      "--transfer-schema-ownership",
      "--json",
    ]);
    expect(calls[0]!.env.OKE_ADMIN_DATABASE_URL).toBe(ADMIN);
    expect(new URL(calls[0]!.env.MIGRATE_DATABASE_URL!).username).toBe("oke_migrate");
    // No server behind the admin URL: the CREATE grant fails, and the stack keeps its admin URL.
    expect(result.ok).toBe(false);
    expect(stackEnv.DATABASE_URL).toBe(ADMIN);
  });

  test("an app with no okmodel.config.ts is left on its admin URL, with the reason", async () => {
    const stackEnv: Record<string, string> = { OKE_STORE_SQL_URL: ADMIN, DATABASE_URL: ADMIN };
    const result = await provisionDevRolesIntoStack({ cwd: root, stackEnv });
    expect(result).toEqual({
      ok: false,
      reason: "no okmodel.config.ts — the roles are declared there",
    });
    expect(stackEnv.DATABASE_URL).toBe(ADMIN);
    expect(hasOkModelConfig(root)).toBe(false);
  });

  test("an okm failure is one scrubbed line, never a URL or a password", async () => {
    await Bun.write(join(root, "okmodel.config.ts"), "export default {};\n");
    const stackEnv: Record<string, string> = { OKE_STORE_SQL_URL: ADMIN };
    const result = await provisionDevRolesIntoStack({
      cwd: root,
      stackEnv,
      spawn: fakeOkm(
        {
          ...ok,
          ok: false,
          exit: 1,
          errors: [{ code: "OKM1999", summary: `could not log in to ${ADMIN} with adminpw` }],
        },
        [],
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("OKM1999");
      expect(result.reason).not.toContain("adminpw");
      expect(result.reason).not.toContain("postgres://");
    }
  });

  test("a stack with no database URL is skipped", async () => {
    const result = await provisionDevRolesIntoStack({ cwd: root, stackEnv: {} });
    expect(result).toEqual({ ok: false, reason: "the stack has no database URL" });
  });
});
