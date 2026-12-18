import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";
import { v } from "okmodel/validate";

/** Is `value` an http(s) URL the redirector will follow? */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Short links. The owner check lives in the flows; the public redirect reads any row. */
export const links = table(
  "links",
  {
    id: t.text().primaryKey().default(okid()),
    userId: t.text(),
    code: t
      .text()
      .unique()
      .default(okid({ length: 8, lookAlikes: false, symbols: false }))
      .validate([
        v.min(2, "code_too_short"),
        v.rule<string>((code) => code.length <= 32, "code", "code_too_long"),
        v.rule<string>((code) => /^[a-zA-Z0-9_-]+$/.test(code), "code", "code_invalid"),
      ]),
    url: t
      .text()
      .validate([
        v.trim(),
        v.min(8, "url_too_short"),
        v.rule<string>((url) => url.length <= 2048, "url", "url_too_long"),
        v.rule<string>(isHttpUrl, "url", "url_not_http"),
      ]),
    clicks: t.integer().default(0),
    expiresAt: t.timestamptz().nullable(),
    archivedAt: t.timestamptz().nullable(),
    createdAt: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Shorter links") },
);
