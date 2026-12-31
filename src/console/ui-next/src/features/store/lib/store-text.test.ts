import { describe, expect, test } from "bun:test";
import { storeErrorText, storeLocale } from "./store-text.ts";

const refused = {
  code: "StoreRefused",
  message: "StoreRefused",
  data: { reason: "The SQL box runs reads…", kind: "sqlOther" },
};

describe("storeErrorText", () => {
  test("words a known refusal in the page's language", () => {
    const en = storeLocale("en-US").text;
    const ar = storeLocale("ar-SA").text;
    expect(storeErrorText(refused, en)).toBe(en.refusal["sqlOther"]!);
    expect(storeErrorText(refused, ar)).toBe(ar.refusal["sqlOther"]!);
    expect(ar.refusal["sqlOther"]).not.toBe(en.refusal["sqlOther"]);
  });

  test("puts the names a refusal is about after its words", () => {
    const { text } = storeLocale("ar");
    const data = { kind: "sqlHidden", detail: "notes (secret)", reason: "…" };
    expect(storeErrorText({ code: "StoreRefused", data }, text)).toBe(
      `${text.refusal["sqlHidden"]!} notes (secret)`,
    );
  });

  test("counts rows in Arabic", () => {
    const { text } = storeLocale("ar");
    expect([0, 1, 2, 3, 11, 103].map(text.wouldChange)).toEqual([
      "سيتغيّر 0 صف",
      "سيتغيّر صف واحد",
      "سيتغيّر صفّان",
      "سيتغيّر 3 صفوف",
      "سيتغيّر 11 صفاً",
      "سيتغيّر 103 صفوف",
    ]);
  });

  test("shows the server's words for everything else", () => {
    const { text } = storeLocale("ar");
    const data = { reason: 'relation "x" does not exist' };
    expect(storeErrorText({ code: "StoreRefused", message: "StoreRefused", data }, text)).toBe(
      data.reason,
    );
    expect(storeErrorText({ code: "AuthFailed", data: {} }, text)).toBe("AuthFailed");
  });
});
