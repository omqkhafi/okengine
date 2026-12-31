import { describe, expect, test } from "bun:test";
import { reviewErrorText } from "./review-error.ts";

describe("reviewErrorText", () => {
  test("words the codes a resolve can answer with", () => {
    for (const code of ["Conflict", "JournalLeaseBusy"]) {
      expect(reviewErrorText({ code })).not.toContain(code);
    }
  });

  test("shows the server's words for anything else, and the code only without them", () => {
    expect(reviewErrorText({ code: "Forbidden", message: "Not allowed." })).toBe("Not allowed.");
    expect(reviewErrorText({ code: "Forbidden" })).toBe("Forbidden");
  });
});
