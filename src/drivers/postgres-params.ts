/**
 * SQL placeholders: `?` to Postgres `$1…$n` and `$n` back to `?`, over one
 * lexer that skips strings, quoted identifiers and comments.
 */

import { OKE_ERRORS, OkeError } from "../kernel/errors.ts";

/** The only places a scan has to stop: a quote, a `$`, a comment opener, a `?`. */
const NEXT_TOKEN = /['"$?]|--|\/\*/g;
/** Body and closing quote of an `E'…'` string (backslash escapes and `''`). */
const ESCAPE_STRING_REST = /[^'\\]*(?:(?:\\[\s\S]|'')[^'\\]*)*'/y;
/** Opening `$$` or `$tag$` of a dollar-quoted body. */
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const LINE_END = /[\n\r]/g;
const BLOCK_MARK = /\/\*|\*\//g;
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;

/** Index after the closing quote of an `E'…'` string whose body starts at `from`. */
function escapeStringEnd(sql: string, from: number): number {
  ESCAPE_STRING_REST.lastIndex = from;
  return ESCAPE_STRING_REST.test(sql) ? ESCAPE_STRING_REST.lastIndex : sql.length;
}

/** Index after the next `close` at or past `from`, or the end of an unterminated one. */
function after(sql: string, close: string, from: number): number {
  const at = sql.indexOf(close, from);
  return at === -1 ? sql.length : at + close.length;
}

/** Index after the block comment opened before `from`. Postgres comments nest. */
function blockCommentEnd(sql: string, from: number): number {
  BLOCK_MARK.lastIndex = from;
  let depth = 1;
  while (depth > 0) {
    const mark = BLOCK_MARK.exec(sql);
    if (!mark) return sql.length;
    depth += mark[0] === "/*" ? 1 : -1;
  }
  return BLOCK_MARK.lastIndex;
}

/**
 * Index of the next `?` or `$<digit>` at or past `from` that is SQL code: not
 * in a string (`'…'`, `E'…'`, `$tag$…$tag$`), a quoted identifier or a comment.
 * `-1` when there is none.
 */
function nextMark(sql: string, from: number): number {
  let at = from;
  for (;;) {
    NEXT_TOKEN.lastIndex = at;
    const match = NEXT_TOKEN.exec(sql);
    if (!match) return -1;
    const i = match.index;
    const token = match[0];
    const prev = sql[i - 1] ?? "";
    at = i + token.length;
    if (token === "'") {
      const escapes = (prev === "e" || prev === "E") && !IDENT_CHAR.test(sql[i - 2] ?? "");
      // A doubled `''` needs no case of its own: it reads as two adjacent strings.
      at = escapes ? escapeStringEnd(sql, at) : after(sql, "'", at);
    } else if (token === '"') {
      at = after(sql, '"', at);
    } else if (token === "--") {
      LINE_END.lastIndex = at;
      at = LINE_END.test(sql) ? LINE_END.lastIndex : sql.length;
    } else if (token === "/*") {
      at = blockCommentEnd(sql, at);
    } else if (token === "$") {
      // `a$b` is an identifier, not the start of a quote or a parameter.
      if (IDENT_CHAR.test(prev)) continue;
      DOLLAR_TAG.lastIndex = i;
      const tag = DOLLAR_TAG.exec(sql)?.[0];
      if (tag) at = after(sql, tag, i + tag.length);
      else if (/\d/.test(sql[at] ?? "")) return i;
    } else {
      return i;
    }
  }
}

/**
 * Convert `?` placeholders to Postgres `$1…$n`.
 *
 * A `?` is left alone inside a string (`'…'`, `E'…'`, `$tag$…$tag$`), a quoted
 * identifier, or a comment, and in the operators `?|`, `?&` and `@?`. `??`
 * becomes a literal `?`: that is how to write the jsonb key-exists operator
 * (or call `jsonb_exists()`). With values bound, every other `?` is a
 * placeholder; with none bound it stays as written.
 *
 * A statement with no `?` placeholder is not checked, so `$n` SQL passes through.
 *
 * @param sql - SQL with `?` placeholders
 * @param values - Bound values
 * @throws OkeError `STORE_SQL_PLACEHOLDERS` (OKE1120) when the `?` count is not
 * the value count, or `?` and `$n` are mixed
 */
export function toPostgresParams(sql: string, values: readonly unknown[] = []): string {
  const bind = values.length > 0;
  if (!sql.includes("?")) return sql;
  if (!bind && !sql.includes("??")) return sql;

  let out = "";
  let copied = 0;
  let count = 0;
  let numbered = false;
  let at = 0;
  for (;;) {
    const i = nextMark(sql, at);
    if (i === -1) break;
    at = i + 1;
    if (sql[i] === "$") {
      numbered = true;
      continue;
    }
    const prev = sql[i - 1] ?? "";
    const next = sql[at];
    if (next === "?") {
      out += sql.slice(copied, at);
      copied = ++at;
    } else if ((next === "|" || next === "&") && sql[at + 1] !== next) {
      // `?|` / `?&`. Doubled (`?||`, `?&&`) is a placeholder, then an operator.
      at++;
    } else if (prev === "@" && sql[i - 2] !== "@" && sql[i - 2] !== "<") {
      // jsonpath `@?`. `@@?` and `<@?` end in a placeholder.
    } else if (bind) {
      out += `${sql.slice(copied, i)}$${++count}`;
      copied = at;
    }
  }

  if (count > 0 && (count !== values.length || numbered)) {
    throw new OkeError(OKE_ERRORS.STORE_SQL_PLACEHOLDERS, {
      problem: numbered
        ? "it mixes `?` and `$n` placeholders"
        : `it has ${count} \`?\` placeholder(s) and ${values.length} bound value(s)`,
    });
  }
  return out + sql.slice(copied);
}

/** The digits of a `$n` placeholder, from the character after the `$`. */
const PARAM_NUMBER = /\d+/y;

/**
 * Convert Postgres `$n` placeholders to `?`, with the values in the order the
 * `?` read them: a reused `$1` repeats its value, `$2, $1` swaps them. For a
 * connection that only binds `?` (the `memory` driver). A `$n` in a string,
 * quoted identifier or comment is left alone; SQL with no `$n` is returned as
 * written.
 *
 * @param sql - SQL with `$n` placeholders
 * @param values - Bound values, `$1` first
 * @throws OkeError `STORE_SQL_PLACEHOLDERS` (OKE1120) when a `$n` has no value,
 * or `?` and `$n` are mixed
 */
export function fromPostgresParams(
  sql: string,
  values: readonly unknown[] = [],
): { readonly sql: string; readonly params: readonly unknown[] } {
  if (!sql.includes("$")) return { sql, params: values };

  const params: unknown[] = [];
  let out = "";
  let copied = 0;
  let question = false;
  for (let i = nextMark(sql, 0); i !== -1; i = nextMark(sql, i + 1)) {
    if (sql[i] === "?") {
      question = true;
      continue;
    }
    PARAM_NUMBER.lastIndex = i + 1;
    const digits = PARAM_NUMBER.exec(sql)![0];
    const n = Number(digits);
    if (n < 1 || n > values.length) {
      throw new OkeError(OKE_ERRORS.STORE_SQL_PLACEHOLDERS, {
        problem: `it uses $${digits} and has ${values.length} bound value(s)`,
      });
    }
    params.push(values[n - 1]);
    out += `${sql.slice(copied, i)}?`;
    copied = i + 1 + digits.length;
  }

  if (params.length === 0) return { sql, params: values };
  if (question) {
    throw new OkeError(OKE_ERRORS.STORE_SQL_PLACEHOLDERS, {
      problem: "it mixes `?` and `$n` placeholders",
    });
  }
  return { sql: out + sql.slice(copied), params };
}
