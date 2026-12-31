import { describe, expect, test } from "bun:test";
import { auditColumns, auditValueText } from "./audit-change.ts";
import { auditLocale } from "./audit-text.ts";

describe("audit change", () => {
  test("an insert has after, a delete before, an update both", () => {
    expect(auditColumns({ op: "insert", changes: { total: 1 } })).toEqual([
      { column: "total", after: 1 },
    ]);
    expect(auditColumns({ op: "delete", changes: { total: 1 } })).toEqual([
      { column: "total", before: 1 },
    ]);
    expect(auditColumns({ op: "update", changes: { total: [1, 2] } })).toEqual([
      { column: "total", before: 1, after: 2 },
    ]);
  });

  test("a value masked as a whole shows on both sides", () => {
    expect(auditColumns({ op: "update", changes: { mail: "***" } })).toEqual([
      { column: "mail", before: "***", after: "***" },
    ]);
  });

  test("null is a value and a missing side is a dash", () => {
    expect(auditValueText(null)).toBe("null");
    expect(auditValueText(undefined)).toBe("—");
    expect(auditValueText("x")).toBe("x");
  });

  test("words a masked value in the page's language", () => {
    const { redacted } = auditLocale("ar").text;
    expect(redacted).not.toBe("[redacted]");
    expect(auditValueText("[redacted]", redacted)).toBe(redacted);
    expect(auditValueText("kept", redacted)).toBe("kept");
  });
});
