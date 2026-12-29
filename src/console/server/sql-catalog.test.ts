import { describe, expect, test } from "bun:test";
import { applyTableRowSecurity } from "./sql-catalog.ts";
import type { ConsoleStoreChild } from "./store.ts";

const emptyWillNot = { writerFlowIds: [], signals: [], channels: [] };
const emptyCache = {
  producedByRead: "c",
  invalidatedByWrites: [] as string[],
  invalidatingFlowIds: [] as string[],
};

function child(name: string, kind: ConsoleStoreChild["kind"] = "table"): ConsoleStoreChild {
  return {
    name,
    effectRef: `sql:${name}`,
    kind,
    writers: [],
    readers: [],
    cache: emptyCache,
    willNotFire: emptyWillNot,
    piiColumns: [],
    columnDescriptions: {},
  };
}

describe("applyTableRowSecurity", () => {
  test("marks tables and leaves catalog folders alone", () => {
    const out = applyTableRowSecurity(
      [child("comments"), child("policies", "policy")],
      new Map([["public.comments", { rls: true, policies: 2 }]]),
    );
    expect(out.map((row) => [row.rls, row.rlsPolicyCount])).toEqual([
      [true, 2],
      [undefined, undefined],
    ]);
  });

  test("a table the database does not have keeps no flag", () => {
    expect(applyTableRowSecurity([child("comments")], new Map())[0]?.rls).toBeUndefined();
  });

  test("two tables with one name in two schemas keep their own flags", () => {
    const out = applyTableRowSecurity(
      [
        { ...child("events"), schema: "public" },
        { ...child("events"), schema: "audit" },
      ],
      new Map([
        ["public.events", { rls: false, policies: 0 }],
        ["audit.events", { rls: true, policies: 3 }],
      ]),
    );
    expect(out.map((row) => [row.rls, row.rlsPolicyCount])).toEqual([
      [false, 0],
      [true, 3],
    ]);
  });
});
