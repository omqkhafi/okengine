/**
 * URL search of the Audit page: its filters, and the language.
 */

/** Filters as the URL holds them. */
export interface AuditSearch {
  readonly table?: string;
  readonly row?: string;
  readonly person?: string;
  readonly tenant?: string;
  readonly op?: "insert" | "update" | "delete";
  /** Local `datetime-local` value. */
  readonly from?: string;
  /** Local `datetime-local` value. */
  readonly to?: string;
  /** `en` or `ar`. Without it the browser's language decides. */
  readonly lang?: "en" | "ar";
}

const TEXT = ["table", "row", "person", "tenant", "from", "to"] as const;

/**
 * Keep only the known, non-empty search keys.
 *
 * @param search - Raw router search
 */
export function validateAuditSearch(search: Record<string, unknown>): AuditSearch {
  const out: Record<string, string> = {};
  for (const key of TEXT) {
    const value = search[key];
    // The router parses `?row=12` to a number.
    if (typeof value === "string" || typeof value === "number") {
      if (String(value) !== "") out[key] = String(value);
    }
  }
  const { op, lang } = search;
  if (op === "insert" || op === "update" || op === "delete") out["op"] = op;
  if (lang === "en" || lang === "ar") out["lang"] = lang;
  return out;
}

/**
 * ISO time of a `datetime-local` value, in the viewer's time zone.
 *
 * @param local - `YYYY-MM-DDTHH:mm`
 * @returns `undefined` for an empty or unreadable value
 */
export function isoFromLocal(local: string | undefined): string | undefined {
  if (local === undefined) return undefined;
  const at = new Date(local);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}
