/**
 * What a statement typed into the Console's SQL box is, read by the server and the page.
 *
 * It picks the path and the words only. OKModel and the database logins stay the guard: a
 * read runs on a read-only login, and `writeSql()` refuses what is not one write.
 *
 * Browser-safe: no imports.
 */

/** One token. Comments and white space are not tokens. */
export interface SqlToken {
  readonly kind: "word" | "ident" | "string" | "number" | "symbol";
  /** A word in lower case, a quoted identifier without its quotes, else as written. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * `read` runs on the read-only login. `write` is one `INSERT`, `UPDATE`, `DELETE` or `MERGE`.
 * `other` (DDL, `GRANT`, `CALL`, `EXPLAIN ANALYZE`, …) the box does not run.
 */
export type SqlKind = "read" | "write" | "other";

/** What a text is. */
export interface SqlClass {
  readonly kind: SqlKind;
  /** The main command in upper case, after a `WITH`. `""` for a text with none. */
  readonly command: string;
  /** The table a write changes. */
  readonly target?: { readonly schema?: string; readonly name: string };
  /** The write has a `RETURNING` of its own. */
  readonly returning: boolean;
  /** How many statements the text holds. */
  readonly statements: number;
}

const WORD_START = /[\p{L}_]/u;
const WORD_PART = /[\p{L}\p{N}_$]/u;
const DOLLAR_TAG = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u;

/** End of the quoted text that opens at `from`. A doubled quote is a character of it. */
function quoteEnd(text: string, from: number, quote: string, escapes: boolean): number {
  for (let at = from + 1; at < text.length; at += 1) {
    if (escapes && text[at] === "\\") at += 1;
    else if (text[at] === quote) {
      if (text[at + 1] !== quote) return at + 1;
      at += 1;
    }
  }
  return text.length;
}

/** End of the block comment that opens at `from`. PostgreSQL nests them. */
function commentEnd(text: string, from: number): number {
  let depth = 1;
  let at = from + 2;
  while (at < text.length && depth > 0) {
    if (text.startsWith("*/", at)) {
      depth -= 1;
      at += 2;
    } else if (text.startsWith("/*", at)) {
      depth += 1;
      at += 2;
    } else at += 1;
  }
  return at;
}

/**
 * The tokens of a text, as PostgreSQL reads them with `standard_conforming_strings` on. An
 * open quote or comment runs to the end.
 *
 * @param text - SQL
 */
export function sqlTokens(text: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let at = 0;
  const push = (kind: SqlToken["kind"], value: string, end: number): void => {
    tokens.push({ kind, text: value, start: at, end });
    at = end;
  };
  while (at < text.length) {
    const ch = text[at]!;
    if (/\s/.test(ch)) at += 1;
    else if (text.startsWith("--", at)) {
      const line = text.indexOf("\n", at);
      at = line === -1 ? text.length : line + 1;
    } else if (text.startsWith("/*", at)) at = commentEnd(text, at);
    else if (ch === "'") {
      const end = quoteEnd(text, at, "'", false);
      push("string", text.slice(at, end), end);
    } else if (ch === '"') {
      const end = quoteEnd(text, at, '"', false);
      push("ident", text.slice(at + 1, end - 1).replaceAll('""', '"'), end);
    } else if ((ch === "e" || ch === "E") && text[at + 1] === "'") {
      const end = quoteEnd(text, at + 1, "'", true);
      push("string", text.slice(at, end), end);
    } else if (ch === "$" && DOLLAR_TAG.test(text.slice(at))) {
      const tag = DOLLAR_TAG.exec(text.slice(at))![0];
      const close = text.indexOf(tag, at + tag.length);
      const end = close === -1 ? text.length : close + tag.length;
      push("string", text.slice(at, end), end);
    } else if (WORD_START.test(ch)) {
      let end = at + 1;
      while (end < text.length && WORD_PART.test(text[end]!)) end += 1;
      push("word", text.slice(at, end).toLowerCase(), end);
    } else if (/\d/.test(ch)) {
      let end = at + 1;
      while (end < text.length && /[\w.]/.test(text[end]!)) end += 1;
      push("number", text.slice(at, end), end);
    } else push("symbol", ch, at + 1);
  }
  return tokens;
}

const WRITES = new Set(["insert", "update", "delete", "merge"]);
const QUERIES = new Set(["select", "values", "table"]);
/** Statements that change the database, its settings or the session. */
const OTHERS = new Set(
  (
    "abort alter analyse analyze begin call checkpoint close cluster comment commit copy create " +
    "deallocate declare discard do drop end execute fetch grant import listen load lock move " +
    "notify prepare reassign refresh reindex release replace reset revoke rollback savepoint " +
    "security set start truncate unlisten vacuum"
  ).split(" "),
);

const isSymbol = (token: SqlToken | undefined, text: string): boolean =>
  token?.kind === "symbol" && token.text === text;
const isWord = (token: SqlToken | undefined, text: string): boolean =>
  token?.kind === "word" && token.text === text;

/** Parentheses each token is inside. */
function depthsOf(tokens: readonly SqlToken[]): number[] {
  let depth = 0;
  return tokens.map((token) => {
    if (isSymbol(token, ")")) depth -= 1;
    const own = depth;
    if (isSymbol(token, "(")) depth += 1;
    return own;
  });
}

/** Index of the statement's own command, after a `WITH` that may stand in front. */
function mainIndex(tokens: readonly SqlToken[]): number {
  if (!isWord(tokens[0], "with")) return tokens.findIndex((token) => !isSymbol(token, "("));
  const depths = depthsOf(tokens);
  return tokens.findIndex(
    (token, at) =>
      depths[at] === 0 &&
      token.kind === "word" &&
      (WRITES.has(token.text) || QUERIES.has(token.text)) &&
      // `with update as (…)` names a CTE.
      !isWord(tokens[at - 1], "with") &&
      !isWord(tokens[at - 1], "recursive") &&
      !isSymbol(tokens[at - 1], ","),
  );
}

/** True when an `EXPLAIN` asks for `ANALYZE`, which runs the statement. */
function explainRuns(tokens: readonly SqlToken[]): boolean {
  const analyze = (token: SqlToken | undefined) =>
    isWord(token, "analyze") || isWord(token, "analyse");
  let at = 1;
  const next = tokens[2];
  const options =
    isSymbol(tokens[1], "(") &&
    !(next?.kind === "word" && (QUERIES.has(next.text) || next.text === "with")) &&
    !isSymbol(next, "(");
  if (options) {
    for (at = 2; at < tokens.length && !isSymbol(tokens[at], ")"); at += 1) {
      if (analyze(tokens[at])) return true;
    }
    return false;
  }
  for (; analyze(tokens[at]) || isWord(tokens[at], "verbose"); at += 1) {
    if (analyze(tokens[at])) return true;
  }
  return false;
}

/** The table named after a write command: `[INTO | FROM] [ONLY] [schema.]name`. */
function targetOf(tokens: readonly SqlToken[], main: number): SqlClass["target"] {
  let at = main + 1;
  if (isWord(tokens[at], "into") || isWord(tokens[at], "from")) at += 1;
  if (isWord(tokens[at], "only")) at += 1;
  const names: string[] = [];
  for (;;) {
    const token = tokens[at];
    if (token?.kind !== "word" && token?.kind !== "ident") break;
    names.push(token.text);
    if (!isSymbol(tokens[at + 1], ".")) break;
    at += 2;
  }
  const name = names.pop();
  if (name === undefined) return undefined;
  const schema = names.pop();
  return schema === undefined ? { name } : { schema, name };
}

/** One statement, without its `;`. */
function classifyOne(tokens: readonly SqlToken[]): Omit<SqlClass, "statements"> {
  const main = mainIndex(tokens);
  const word = tokens[main]?.kind === "word" ? tokens[main]!.text : "";
  const command = word.toUpperCase();
  if (word === "explain" && explainRuns(tokens.slice(main))) {
    return { kind: "other", command: "EXPLAIN ANALYZE", returning: false };
  }
  if (OTHERS.has(word)) return { kind: "other", command, returning: false };
  // Anything unknown is a read: the read-only login answers for it.
  if (!WRITES.has(word)) return { kind: "read", command, returning: false };
  const depths = depthsOf(tokens);
  const target = targetOf(tokens, main);
  const returning = tokens.some(
    (token, at) =>
      at > main &&
      depths[at] === 0 &&
      isWord(token, "returning") &&
      // Reserved, so elsewhere it is a column after a dot or a label after AS.
      !isSymbol(tokens[at - 1], ".") &&
      !isWord(tokens[at - 1], "as"),
  );
  return { kind: "write", command, returning, ...(target ? { target } : {}) };
}

/** The tokens of each statement of a text. */
function statementsOf(text: string): SqlToken[][] {
  const out: SqlToken[][] = [[]];
  for (const token of sqlTokens(text)) {
    if (isSymbol(token, ";")) out.push([]);
    else out[out.length - 1]!.push(token);
  }
  return out.filter((tokens) => tokens.length > 0);
}

/**
 * Classify a text. With several statements it is the one that needs the most care: `other`,
 * else `write`, else the first read.
 *
 * @param text - SQL
 */
export function classifySql(text: string): SqlClass {
  const each = statementsOf(text).map(classifyOne);
  const found = each.find((one) => one.kind === "other") ??
    each.find((one) => one.kind === "write") ??
    each[0] ?? { kind: "read" as const, command: "", returning: false };
  return { ...found, statements: each.length };
}
