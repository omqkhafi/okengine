/**
 * Identifiers in the SQL text the catalog sheets write for copying.
 */

/**
 * Quote one SQL identifier.
 *
 * @param name - Table, column, index, function or trigger name
 */
export function quotePgIdent(name: string): string {
  return `"${name.replaceAll('"', "")}"`;
}

/**
 * True when `name` is a simple SQL identifier.
 *
 * @param name - Identifier
 */
export function isPgIdent(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(name);
}
