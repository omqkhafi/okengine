import { describe, expect, test } from "bun:test";
import { STORE_TEXT, storeErrorText } from "./store-text.ts";

const refused = {
  code: "StoreRefused",
  message: "StoreRefused",
  data: { reason: "The SQL box runs reads…", kind: "sqlOther" },
};

describe("storeErrorText", () => {
  test("words a known refusal as the page does", () => {
    expect(storeErrorText(refused)).toBe(STORE_TEXT.refusal["sqlOther"]!);
  });

  test("puts the names a refusal is about after its words", () => {
    const data = { kind: "sqlHidden", detail: "notes (secret)", reason: "…" };
    expect(storeErrorText({ code: "StoreRefused", data })).toBe(
      `${STORE_TEXT.refusal["sqlHidden"]!} notes (secret)`,
    );
  });

  test("shows the server's words for everything else", () => {
    const data = { reason: 'relation "x" does not exist' };
    expect(storeErrorText({ code: "StoreRefused", message: "StoreRefused", data })).toBe(
      data.reason,
    );
    expect(storeErrorText({ code: "AuthFailed", data: {} })).toBe("AuthFailed");
  });
});
