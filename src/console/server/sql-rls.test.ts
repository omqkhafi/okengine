import { describe, expect, test } from "bun:test";
import { applySqlTableRls } from "./sql-catalog.ts";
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

describe("applySqlTableRls", () => {
  test("stamps table rows and leaves catalog folders alone", () => {
    const out = applySqlTableRls(
      [child("comments"), child("customer_requests"), child("policies", "policy")],
      new Map([
        ["public.comments", true],
        ["public.customer_requests", false],
      ]),
    );
    expect(out.find((row) => row.name === "comments")?.rls).toBe(true);
    expect(out.find((row) => row.name === "customer_requests")?.rls).toBe(false);
    expect(out.find((row) => row.name === "policies")?.rls).toBeUndefined();
  });

  test("keeps an existing off flag when the engine has no live rows", () => {
    const rows = [{ ...child("comments"), rls: false }];
    expect(applySqlTableRls(rows, new Map())[0]?.rls).toBe(false);
  });

  test("Manifest declared RLS wins when live catalog is empty", () => {
    const out = applySqlTableRls(
      [child("bookings")],
      new Map(),
      new Map([["public.bookings", true]]),
    );
    expect(out[0]?.rls).toBe(true);
  });

  test("stamps policy counts on tables and leaves catalog folders alone", () => {
    const out = applySqlTableRls(
      [child("comments"), child("policies", "policy")],
      new Map([["public.comments", true]]),
      undefined,
      new Map([["public.comments", 2]]),
    );
    expect(out.find((row) => row.name === "comments")?.rlsPolicyCount).toBe(2);
    expect(out.find((row) => row.name === "policies")?.rlsPolicyCount).toBeUndefined();
  });

  test("two tables with one name in two schemas keep their own flags", () => {
    const out = applySqlTableRls(
      [
        { ...child("events"), schema: "public" },
        { ...child("events"), schema: "audit" },
      ],
      new Map([
        ["public.events", false],
        ["audit.events", true],
      ]),
      undefined,
      new Map([["audit.events", 3]]),
    );
    expect(out.map((row) => [row.rls, row.rlsPolicyCount])).toEqual([
      [false, 0],
      [true, 3],
    ]);
  });
});
