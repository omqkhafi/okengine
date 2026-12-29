import { describe, expect, test } from "bun:test";
import { storeErrorText, storeLocale } from "./store-text.ts";

const refused = {
  code: "StoreRefused",
  message: "StoreRefused",
  data: { reason: "Writing from the SQL box needs…", kind: "sqlWrite" },
};

describe("storeErrorText", () => {
  test("words a known refusal in the page's language", () => {
    const en = storeLocale("en-US").text;
    const ar = storeLocale("ar-SA").text;
    expect(storeErrorText(refused, en)).toBe(en.refusal["sqlWrite"]!);
    expect(storeErrorText(refused, ar)).toBe(ar.refusal["sqlWrite"]!);
    expect(ar.refusal["sqlWrite"]).not.toBe(en.refusal["sqlWrite"]);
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
