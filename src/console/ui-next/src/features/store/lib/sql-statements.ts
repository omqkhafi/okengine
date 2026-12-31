/**
 * Statement bounds for the SQL query console (run current / selection).
 */

import { classifySql, sqlTokens } from "../../../../../sql-statement.ts";
import { splitSqlPreservingStrings } from "./sql-format.ts";

/** One executable statement in a buffer. */
export type SqlStatement = {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** 1-based line of the first non-whitespace character. */
  readonly startLine: number;
};

/**
 * Split SQL on the `;` tokens: not one in a comment, a quote or a dollar quote. Trailing text
 * without a semicolon is kept, and a piece that is only comments is left out.
 *
 * @param sql - Editor buffer
 */
export function splitSqlStatements(sql: string): readonly SqlStatement[] {
  const out: SqlStatement[] = [];
  let start = 0;
  let first: number | undefined;
  const push = (end: number): void => {
    if (first !== undefined) {
      const text = sql.slice(start, end).trim();
      out.push({ text, start, end, startLine: lineAtOffset(sql, first) });
    }
    start = end;
    first = undefined;
  };
  for (const token of sqlTokens(sql)) {
    if (token.kind === "symbol" && token.text === ";") push(token.end);
    else first ??= token.start;
  }
  push(sql.length);
  return out;
}

/**
 * How the box runs a batch. A write runs alone: each statement commits on its own, so a write
 * beside anything else is refused before anything is sent.
 *
 * @param batch - Statements about to run
 */
export function planSqlRun(batch: readonly string[]): "read" | "write" | "mixed" {
  const found = batch.map((text) => classifySql(text));
  if (!found.some((one) => one.kind === "write")) return "read";
  return batch.length === 1 && found[0]!.statements === 1 && found[0]!.kind === "write"
    ? "write"
    : "mixed";
}

/**
 * Statement that contains `cursor` (or the last one before it).
 *
 * @param sql - Editor buffer
 * @param cursor - Caret offset
 */
export function statementAtCursor(sql: string, cursor: number): SqlStatement | null {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) return null;
  const clamped = Math.max(0, Math.min(cursor, sql.length));
  for (const stmt of statements) {
    if (clamped >= stmt.start && clamped <= stmt.end) return stmt;
  }
  return statements[statements.length - 1] ?? null;
}

/**
 * Text to execute: the selection when non-empty, otherwise the statement at the caret.
 *
 * @param sql - Editor buffer
 * @param selectionStart - Selection anchor
 * @param selectionEnd - Selection focus
 */
export function sqlToRun(sql: string, selectionStart: number, selectionEnd: number): string {
  const from = Math.min(selectionStart, selectionEnd);
  const to = Math.max(selectionStart, selectionEnd);
  if (to > from) {
    const selected = sql.slice(from, to).trim();
    if (selected.length > 0) return selected;
  }
  return statementAtCursor(sql, from)?.text ?? sql.trim();
}

/**
 * Statements to execute for current / selection / whole script.
 *
 * @param sql - Editor buffer
 * @param selectionStart - Selection anchor
 * @param selectionEnd - Selection focus
 * @param mode - Current statement, selection, or all
 */
export function sqlBatchToRun(
  sql: string,
  selectionStart: number,
  selectionEnd: number,
  mode: "current" | "all",
): readonly string[] {
  if (mode === "all") {
    return splitSqlStatements(sql).map((stmt) => stmt.text);
  }
  const from = Math.min(selectionStart, selectionEnd);
  const to = Math.max(selectionStart, selectionEnd);
  if (to > from) {
    const selected = sql.slice(from, to);
    const parts = splitSqlStatements(selected).map((stmt) => stmt.text);
    if (parts.length > 0) return parts;
  }
  const one = statementAtCursor(sql, from)?.text ?? sql.trim();
  return one.length > 0 ? [one] : [];
}

/**
 * Prefix a statement with `EXPLAIN` or `EXPLAIN ANALYZE`.
 *
 * @param sql - One statement
 * @param analyze - When true, `EXPLAIN ANALYZE`
 */
export function wrapExplain(sql: string, analyze: boolean): string {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (trimmed.length === 0) return trimmed;
  if (/^EXPLAIN\b/i.test(trimmed)) return trimmed;
  return analyze ? `EXPLAIN ANALYZE ${trimmed}` : `EXPLAIN ${trimmed}`;
}

/**
 * True when the statement is a SELECT (or WITH) that has no LIMIT.
 *
 * @param sql - One statement
 */
export function isUnboundedSelect(sql: string): boolean {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (trimmed.length === 0) return false;
  if (classifySql(trimmed).command !== "SELECT") return false;
  for (const part of splitSqlPreservingStrings(trimmed)) {
    if (part.quoted) continue;
    if (/\bLIMIT\b/i.test(part.text)) return false;
  }
  return true;
}

/**
 * 1-based line number for an offset.
 *
 * @param text - Source
 * @param offset - Character offset
 */
export function lineAtOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * The main command of a statement (`SELECT`, `UPDATE`, …).
 *
 * @param sql - One statement
 */
export function sqlStatementLabel(sql: string): string {
  return classifySql(sql).command || "SQL";
}
