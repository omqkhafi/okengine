/**
 * Personal-field handling for run archival and replay snapshots.
 *
 * @module
 */

/**
 * Pull personal fields from validated input for crypto-shred archival.
 *
 * @param input - Validated flow input
 * @param fields - Property names to archive
 */
export function archiveFromInput(
  input: unknown,
  fields: readonly string[] | undefined,
): Record<string, string> | undefined {
  if (!fields || fields.length === 0) return undefined;
  if (!input || typeof input !== "object") return undefined;
  const obj = input as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const name of fields) {
    const v = obj[name];
    if (typeof v === "string" && v.length > 0) out[name] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Clone input with archived personal fields replaced by shred markers so the
 * replay snapshot never retains cleartext for those keys.
 *
 * @param input - Validated flow input
 * @param fields - Property names that go to {@link archiveFromInput}
 */
export function redactArchivedFields(
  input: unknown,
  fields: readonly string[] | undefined,
): unknown {
  if (input === undefined) return undefined;
  if (!fields || fields.length === 0) return input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const obj = { ...(input as Record<string, unknown>) };
  for (const name of fields) {
    if (typeof obj[name] === "string" && (obj[name] as string).length > 0) {
      obj[name] = "[archived]";
    }
  }
  return obj;
}
