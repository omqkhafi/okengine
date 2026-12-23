/**
 * `vault` driver — adapter wiring and the never-fail-boot degradation path.
 *
 * Dialect cases share one warmed in-memory PGlite (cold WASM once). The
 * on-disk snapshot test still uses a unique tmpdir so reopen-via-URL is real.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuiltinVaultAdapter } from "../elements/vault/builtin-adapter.ts";
import { resetVaultTables } from "../elements/vault/test-helpers.ts";
import { connectPglite } from "./pglite.ts";
import {
  copyEngineTablesTo,
  pgliteWithEngineTables,
  type EngineTablesPglite,
} from "../tables/test-helpers.ts";
import type { SqlConnection } from "./types.ts";
import {
  builtinVaultDriver,
  openBuiltinVaultAdapter,
  resolveVaultSqlUrl,
  VAULT_BAG_ADAPTER,
} from "./vault-builtin.ts";

/** File-scoped warmed PGlite for injected-connection cases. */
let sharedDb: EngineTablesPglite;
let sharedConn: SqlConnection;

beforeAll(async () => {
  sharedDb = await pgliteWithEngineTables({ vault: true });
  sharedConn = sharedDb.conn;
}, 15_000);

afterAll(async () => {
  await sharedDb.close();
});

describe("builtin vault driver", () => {
  test("openBuiltinVaultAdapter unseals an injected connection", async () => {
    await resetVaultTables(sharedConn);
    const first = await openBuiltinVaultAdapter({ connection: sharedConn, env: {} });
    const init = await first.adapter.initialize();
    await first.adapter.unseal(init.masterKey);
    await first.adapter.set("prod/api/stripe", "sk_live_x");

    // A second open over the same connection unseals from the master key.
    const second = await openBuiltinVaultAdapter({
      connection: sharedConn,
      env: { OKE_VAULT_MASTER_KEY: init.masterKey },
    });
    expect(second.adapter.getUnsealer()).not.toBeNull();
    expect((await second.adapter.get("prod/api/stripe"))?.value).toBe("sk_live_x");
  });

  test("a Postgres app without VAULT_DATABASE_URL stops at open: never the app login", async () => {
    const env = { DATABASE_URL: "postgres://oke_app:pw@127.0.0.1:5432/app" };
    await expect(builtinVaultDriver.open({ env })).rejects.toMatchObject({ code: 1121 });
    await expect(openBuiltinVaultAdapter({ env })).rejects.toMatchObject({ code: 1121 });
    expect(resolveVaultSqlUrl({ ...env, VAULT_DATABASE_URL: "postgres://v/db" })).toBe(
      "postgres://v/db",
    );
    expect(resolveVaultSqlUrl({ DATABASE_URL: "memory://app" })).toBe("memory://app");
    expect(resolveVaultSqlUrl({})).toBeUndefined();
  });

  test("an uninitialized vault gives the seed bag, and writing to it says why", async () => {
    await resetVaultTables(sharedConn);
    const bag = await builtinVaultDriver.open({
      connection: sharedConn,
      env: {},
      secrets: { APP_NAME: "demo" },
    });
    expect(bag.get("APP_NAME")).toBe("demo");
    await expect(bag.set!("prod/key", "value")).rejects.toMatchObject({ code: "SEALED" });
    expect(bag.get("prod/key")).toBeUndefined();
    await expect(bag.delete!("APP_NAME")).rejects.toMatchObject({ code: "SEALED" });
    expect(bag.get("APP_NAME")).toBe("demo");
    await bag.close?.();
  });

  test("a failed write reaches the caller, without the SQL, and is not kept", async () => {
    await resetVaultTables(sharedConn);
    const staging = await openBuiltinVaultAdapter({ connection: sharedConn, env: {} });
    const { masterKey } = await staging.adapter.initialize();
    let broken = false;
    const connection: SqlConnection = {
      ...sharedConn,
      async query(sql, params) {
        if (broken && sql.includes("oke_vault_secrets")) {
          throw Object.assign(new Error(`permission denied: ${sql}`), { code: "42501" });
        }
        return sharedConn.query(sql, params);
      },
    };
    const bag = await builtinVaultDriver.open({
      connection,
      env: { OKE_VAULT_MASTER_KEY: masterKey },
    });
    broken = true;
    const error = (await bag.set!("prod/key", "value").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error & { code?: string };
    expect(error.code).toBe("PERMISSION_DENIED");
    expect(error.message).not.toContain("oke_vault_secrets");
    expect(bag.get("prod/key")).toBeUndefined();
    await bag.close?.();
  });

  test("open with no SQL configured degrades to the seed bag", async () => {
    const bag = await builtinVaultDriver.open({
      env: {},
      secrets: { APP_NAME: "demo" },
    });
    try {
      expect(bag.driverId).toBe("vault");
      expect(bag.get("APP_NAME")).toBe("demo");
      expect(bag.get("MISSING")).toBeUndefined();
      expect(bag.names()).toEqual(["APP_NAME"]);
    } finally {
      await bag.close?.();
    }
  });

  test("bag close auto-seals the adapter (SIGTERM → bootResult.close path)", async () => {
    await resetVaultTables(sharedConn);
    const staging = await openBuiltinVaultAdapter({ connection: sharedConn, env: {} });
    const init = await staging.adapter.initialize();
    await staging.adapter.unseal(init.masterKey);
    await staging.adapter.set("prod/api/stripe", "sk_live_z");
    await staging.adapter.seal();

    const bag = await builtinVaultDriver.open({
      connection: sharedConn,
      env: { OKE_VAULT_MASTER_KEY: init.masterKey },
    });
    const held = (bag as unknown as Record<symbol, BuiltinVaultAdapter | undefined>)[
      VAULT_BAG_ADAPTER
    ];
    expect(held).toBeDefined();
    expect(held!.getUnsealer()).not.toBeNull();
    expect(bag.get("prod/api/stripe")).toBe("sk_live_z");

    await bag.close?.();
    expect(held!.getUnsealer()).toBeNull();
    await expect(held!.get("prod/api/stripe")).rejects.toThrow(/sealed/i);
  });

  test("open snapshots live secrets from an initialized vault", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oke-vault-driver-"));
    try {
      await rm(dir, { recursive: true, force: true });
      await copyEngineTablesTo(dir, { vault: true });
      const staging = await connectPglite({ url: dir });
      const opened = await openBuiltinVaultAdapter({ connection: staging, env: {} });
      const init = await opened.adapter.initialize();
      await opened.adapter.unseal(init.masterKey);
      await opened.adapter.set("STRIPE_KEY", "sk_live_y");
      await staging.close();

      const bag = await builtinVaultDriver.open({
        url: dir,
        env: { OKE_VAULT_MASTER_KEY: init.masterKey },
      });
      try {
        expect(bag.names()).toEqual(["STRIPE_KEY"]);
        expect(bag.get("STRIPE_KEY")).toBe("sk_live_y");
      } finally {
        await bag.close?.();
      }

      // Without the master key the vault stays sealed and the bag is empty —
      // boot then reports ordinary gaps instead of a driver failure.
      const sealed = await builtinVaultDriver.open({ url: dir, env: {} });
      try {
        expect(sealed.names()).toEqual([]);
      } finally {
        await sealed.close?.();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("webhook audit without a URL fails open instead of degrading", async () => {
    await expect(
      builtinVaultDriver.open({
        connection: sharedConn,
        env: {},
        audit: { sink: "webhook" },
      }),
    ).rejects.toThrow(/webhookUrl/);
  });
});
