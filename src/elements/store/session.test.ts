import { describe, expect, spyOn, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { sessionSettings } from "okmodel/session";
import { columnTenancy, rlsTenancy } from "okmodel/tenancy";

import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { OKE_ERRORS } from "../../kernel/errors.ts";
import {
  contextRefusalOf,
  isOkmForbidden,
  requestFailureOf,
} from "../../kernel/outcome-unknown.ts";
import { sessionValuesOf } from "../../kernel/principal-context.ts";
import { identityOf } from "../../kernel/principal.ts";
import { store } from "./declare.ts";
import { hasOkeSession } from "./okmodel-schema.ts";
import { createStoreRuntime } from "./runtime.ts";
import { okeSession } from "./session.ts";

const KEY = "session-test-context-key-0123456789abcdef";
const session = okeSession({ keys: [KEY] });
const notes = () => table("notes", { id: t.identity(), title: t.text() });
const rls = rlsTenancy({ key: "tenantId", type: "text" });

describe("okeSession", () => {
  test("a missing or short first key is refused when the schema is declared", () => {
    for (const keys of [[undefined], [""], ["too-short"], [undefined, KEY]]) {
      expect(() => okeSession({ keys })).toThrow(expect.objectContaining({ code: "OKM1709" }));
    }
  });

  test("an unset previous key is left out, so the two variables work outside a rotation", () => {
    expect(okeSession({ keys: [KEY, undefined] }).keys!()).toHaveLength(1);
    expect(okeSession({ keys: [KEY, ""] }).keys!()).toHaveLength(1);
    expect(okeSession({ keys: [KEY, KEY.toUpperCase()] }).keys!()).toHaveLength(2);
  });

  test("a schema carrying it is recognised; another signed session is not", () => {
    expect(hasOkeSession(schema({ tables: [notes()], tenancy: rls, session }))).toBe(true);
    const other = sessionSettings({ user: { type: "text" } }, { signed: { keys: [KEY] } });
    expect(hasOkeSession(schema({ tables: [notes()], tenancy: rls, session: other }))).toBe(false);
  });
});

describe("what the context says about a caller", () => {
  test("an anonymous caller is its own kind with no principal", () => {
    const anonymous = identityOf("http", "r1", "a", {
      userId: null,
      operatorId: null,
      scopes: [],
    });
    expect(sessionValuesOf(anonymous)).toMatchObject({ kind: "anonymous", request: "r1" });
    expect(sessionValuesOf(anonymous)).not.toHaveProperty("principal");
  });
});

describe("an app on Postgres with rlsTenancy and no signed session", () => {
  const boot = async (
    decl: Parameters<typeof createStoreRuntime>[0]["drivers"]["sql"],
    s: object,
  ) => {
    const runtime = createStoreRuntime({
      drivers: { ...memoryDrivers, sql: decl! },
      // Nothing listens: the refusal comes before a connection.
      sql: { db: { name: "db", primary: { url: "postgres://app@127.0.0.1:1/none" } } },
      modelConnect: async () => () => {
        throw new Error("connected");
      },
    });
    runtime.register(store.sql("db", { schema: s as never }));
    try {
      await runtime.startModels();
      return undefined;
    } catch (error) {
      return error as { code?: unknown; message: string };
    } finally {
      await runtime.close();
    }
  };

  test("stops at boot (OKE1122)", async () => {
    const unsigned = schema({ tables: [notes()], tenancy: rls });
    const refused = await boot(postgresDriver, unsigned);
    expect(refused?.code).toBe(OKE_ERRORS.STORE_CONTEXT_MISSING.code);
    expect(refused?.message).toContain("okeSession");
  });

  test("column tenancy needs no key, and PGlite is not held to it", async () => {
    const column = schema({
      tables: [notes()],
      tenancy: columnTenancy({ key: "tenantId", type: "text" }),
    });
    expect((await boot(postgresDriver, column))?.message).toContain("connected");
    const unsigned = schema({ tables: [notes()], tenancy: rls });
    expect((await boot(pgliteDriver, unsigned))?.code).not.toBe(1122);
  });
});

describe("a refused context", () => {
  const refusal = (fieldReason: string) =>
    Object.assign(new Error("The operation is forbidden"), {
      [Symbol.for("okm.error")]: true,
      kind: "forbidden",
      code: "forbidden",
      fieldReason,
      fix: { summary: "do the fix" },
    });

  test("stale or unknown-key is 503 with the reason in the log only (OKE1123)", () => {
    for (const reason of ["context", "key"]) {
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const failure = requestFailureOf(refusal(reason), false);
        expect(failure).toMatchObject({ error: { code: "ServiceUnavailable", data: {} } });
        expect(JSON.stringify(failure)).not.toContain(reason === "key" ? "key" : "context");
        expect(log.mock.calls[0]?.[0]).toBe(
          JSON.stringify({
            event: "store.context.refused",
            oke: 1123,
            reason,
            fix: "do the fix",
          }),
        );
      } finally {
        log.mockRestore();
      }
      expect(isOkmForbidden(refusal(reason))).toBe(false);
    }
  });

  test("every other forbidden reason stays 403", () => {
    for (const reason of ["privilege", "policy", "hatch"]) {
      expect(contextRefusalOf(refusal(reason))).toBeUndefined();
      expect(requestFailureOf(refusal(reason), false)).toMatchObject({
        error: { code: "Forbidden" },
      });
    }
  });
});
