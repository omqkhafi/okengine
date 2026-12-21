/**
 * CDC payload — `{ table, op, key }`, and the declared PK the search embed reads by.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { field, store } from "../elements/store.ts";
import type { Manifest } from "../manifest/types.ts";
import { oke } from "./app.ts";
import {
  declaredPk,
  declaredPkColumn,
  pkColumnByTableFromManifest,
  type CdcPayload,
} from "./cdc-payload.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
});

const manifest: Manifest = {
  oke: "1.0",
  app: "cdc-enrich",
  stores: {
    db: {
      facet: "sql",
      tables: {
        orders: {
          columns: {
            id: { type: "text", primaryKey: true, sqlName: "id" },
            status: { type: "text", sqlName: "status" },
          },
        },
        accounts: {
          columns: {
            code: { type: "text", primaryKey: true, sqlName: "code" },
            name: { type: "text", sqlName: "name" },
          },
        },
        members: {
          columns: {
            userId: { type: "text", primaryKey: true, sqlName: "user_id" },
          },
        },
      },
    },
  },
};

describe("cdc-payload helpers", () => {
  test("declaredPk reads Manifest primaryKey, else id", () => {
    expect(declaredPk(manifest.stores!.db!.tables!.accounts!.columns)).toEqual({
      key: "code",
      sqlName: "code",
    });
    expect(declaredPkColumn(manifest.stores!.db!.tables!.members!.columns)).toBe("user_id");
    expect(declaredPk(undefined)).toEqual({ key: "id", sqlName: "id" });
    expect(declaredPk({ name: { type: "text" } })).toEqual({ key: "id", sqlName: "id" });
  });

  test("pkColumnByTableFromManifest maps every SQL table", () => {
    const map = pkColumnByTableFromManifest(manifest);
    expect(map.get("orders")).toEqual({ key: "id", sqlName: "id" });
    expect(map.get("accounts")).toEqual({ key: "code", sqlName: "code" });
    expect(map.get("members")).toEqual({ key: "userId", sqlName: "user_id" });
    expect(pkColumnByTableFromManifest(undefined).size).toBe(0);
  });
});

describe("dispatchCdc — { table, op, key }", () => {
  test("a flow gets the change and nothing else: table, op, key", async () => {
    const seen: CdcPayload[] = [];
    const db = store.sql("main");
    const orders = store.schema.table("orders", {
      id: field.text().primaryKey(),
      status: field.text(),
    });
    const accounts = store.schema.table("accounts", {
      code: field.text().primaryKey(),
      name: field.text(),
    });
    on(
      db.table(orders).changed(),
      flow("audit.orders", { do: (p: CdcPayload) => void seen.push(p) }),
    );
    on(
      db.table(accounts).changed(),
      flow("audit.accounts", { do: (p: CdcPayload) => void seen.push(p) }),
    );

    const app = oke({ autoBoot: false, name: "cdc-payload", manifest });
    await app.dispatchCdc("orders", { op: "insert", key: { id: "o1" } });
    await app.dispatchCdc("orders", { op: "update", key: { id: "o1" } });
    await app.dispatchCdc("orders", { op: "delete", key: { id: "o1" } });
    await app.dispatchCdc("accounts", { op: "truncate", key: {} });

    expect(seen).toEqual([
      { table: "orders", op: "insert", key: { id: "o1" } },
      { table: "orders", op: "update", key: { id: "o1" } },
      { table: "orders", op: "delete", key: { id: "o1" } },
      { table: "accounts", op: "truncate", key: {} },
    ]);
  });
});
