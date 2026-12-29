import { describe, expect, test } from "bun:test";
import IntlMessageFormat from "intl-messageformat";
import { flattenMessages } from "./messages.ts";
import { builtinAr } from "./catalogs/ar.ts";
import { builtinEn } from "./catalogs/en.ts";

describe("built-in catalogs", () => {
  test("every message parses as ICU MessageFormat", () => {
    const broken: string[] = [];
    for (const [locale, catalog] of Object.entries({ en: builtinEn, ar: builtinAr })) {
      for (const [key, message] of Object.entries(flattenMessages(catalog))) {
        try {
          new IntlMessageFormat(message, locale);
        } catch (error) {
          broken.push(`${locale} ${key}: ${(error as Error).message}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
