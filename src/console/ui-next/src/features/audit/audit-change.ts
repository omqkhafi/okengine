/**
 * The before and after of one entry, column by column.
 */
import type { AuditEntry } from "@/client.ts";

/** One column of a change. A side the operation has no value for is `undefined`. */
export interface AuditColumnChange {
  readonly column: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

/**
 * An insert has only `after`, a delete only `before`, an update `[before, after]`.
 *
 * @param entry - Operation and stored changes
 */
export function auditColumns(
  entry: Pick<AuditEntry, "op" | "changes">,
): readonly AuditColumnChange[] {
  return Object.entries(entry.changes).map(([column, value]) => {
    if (entry.op === "insert") return { column, after: value };
    if (entry.op === "delete") return { column, before: value };
    // A masked column arrives as one value, not as a pair.
    const [before, after] = Array.isArray(value) && value.length === 2 ? value : [value, value];
    return { column, before, after };
  });
}

/**
 * Cell text of one side.
 *
 * @param value - Stored JSON value
 */
export function auditValueText(value: unknown): string {
  if (value === undefined) return "—";
  return typeof value === "string" ? value : JSON.stringify(value);
}
