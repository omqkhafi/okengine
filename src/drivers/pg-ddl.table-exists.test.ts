/** `tableExists`: the runtime runs no DDL for a table the migration role already made. */
import { describe, expect, test } from "bun:test";

import { CdcOutbox } from "./cdc-outbox.ts";
import { tableExists } from "./pg-ddl.ts";

const conn = (found: string | null) => {
  const statements: string[] = [];
  return {
    statements,
    async query(sql: string) {
      statements.push(sql);
      return [{ found }];
    },
    async exec(sql: string) {
      statements.push(sql);
      return { changes: 0 };
    },
  };
};

describe("tableExists", () => {
  test("reads the catalog: a regclass name is found, null is not", async () => {
    expect(await tableExists(conn("oke_cdc_outbox"), "oke_cdc_outbox")).toBe(true);
    expect(await tableExists(conn(null), "oke_cdc_outbox")).toBe(false);
  });
});

describe("CdcOutbox.ensure", () => {
  test("runs no DDL when the table exists", async () => {
    const c = conn("oke_cdc_outbox");
    await new CdcOutbox(c).ensure();
    expect(c.statements.some((s) => /create table/i.test(s))).toBe(false);
  });

  test("creates the table when it is missing", async () => {
    const c = conn(null);
    await new CdcOutbox(c).ensure();
    expect(c.statements.some((s) => /create table/i.test(s))).toBe(true);
  });
});
