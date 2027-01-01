import { describe, expect, test } from "bun:test";
import { isoFromLocal, validateAuditSearch } from "./audit-search.ts";

describe("audit search", () => {
  test("keeps known keys and drops the rest", () => {
    expect(
      validateAuditSearch({
        table: "invoices",
        row: 12,
        op: "drop",
        person: "",
        x: "y",
        // The Console is English only: a language in the URL is dropped.
        lang: "ar",
      }),
    ).toEqual({ table: "invoices", row: "12" });
  });

  test("turns a local time into ISO and drops an unreadable one", () => {
    expect(isoFromLocal("2026-03-04T10:30")).toBe(new Date("2026-03-04T10:30").toISOString());
    expect(isoFromLocal("nope")).toBeUndefined();
    expect(isoFromLocal(undefined)).toBeUndefined();
  });
});
