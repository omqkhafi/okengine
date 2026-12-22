/**
 * HTML escaping, JSON formatting and syntax highlighting.
 *
 * @module
 */

import type { JsonCodeToken } from "./options.ts";

const HTML_ESCAPE: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

/**
 * Escape text for an HTML text node or attribute.
 *
 * @param value - Raw text
 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (ch) => HTML_ESCAPE[ch] ?? ch);
}

/**
 * Pretty-print JSON when the body is valid; otherwise return the raw text.
 *
 * @param raw - Response body
 */
export function prettyJson(raw: string): string {
  return formatJson(raw, false);
}

/**
 * Compact or pretty JSON when the body is valid; otherwise the raw text.
 *
 * @param raw - Response body
 * @param compact - One line when true
 */
export function formatJson(raw: string, compact: boolean): string {
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, compact ? undefined : 2);
  } catch {
    return raw;
  }
}

/**
 * Tokenize JSON for the code-block highlighter.
 *
 * @param source - Pretty-printed JSON (or raw text)
 */
export function tokenizeJson(source: string): JsonCodeToken[] {
  const tokens: JsonCodeToken[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      let end = i + 1;
      while (end < source.length) {
        const next = source[end]!;
        if (next !== " " && next !== "\t" && next !== "\n" && next !== "\r") break;
        end += 1;
      }
      tokens.push({ kind: "space", text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      tokens.push({ kind: "punct", text: ch });
      i += 1;
      continue;
    }
    if (ch === '"') {
      const end = scanJsonString(source, i);
      tokens.push({ kind: "string", text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const end = scanJsonNumber(source, i);
      tokens.push({ kind: "number", text: source.slice(i, end) });
      i = end;
      continue;
    }
    if (source.startsWith("true", i) && !isJsonIdent(source[i + 4])) {
      tokens.push({ kind: "literal", text: "true" });
      i += 4;
      continue;
    }
    if (source.startsWith("false", i) && !isJsonIdent(source[i + 5])) {
      tokens.push({ kind: "literal", text: "false" });
      i += 5;
      continue;
    }
    if (source.startsWith("null", i) && !isJsonIdent(source[i + 4])) {
      tokens.push({ kind: "literal", text: "null" });
      i += 4;
      continue;
    }
    tokens.push({ kind: "space", text: ch });
    i += 1;
  }
  return markJsonKeys(tokens);
}

export function parseJsonValue(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

function isJsonIdent(ch: string | undefined): boolean {
  if (!ch) return false;
  return (
    (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_"
  );
}

function scanJsonString(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  return source.length;
}

function scanJsonNumber(source: string, start: number): number {
  let i = start;
  if (source[i] === "-") i += 1;
  while (i < source.length && source[i]! >= "0" && source[i]! <= "9") i += 1;
  if (source[i] === ".") {
    i += 1;
    while (i < source.length && source[i]! >= "0" && source[i]! <= "9") i += 1;
  }
  const exp = source[i];
  if (exp === "e" || exp === "E") {
    i += 1;
    if (source[i] === "+" || source[i] === "-") i += 1;
    while (i < source.length && source[i]! >= "0" && source[i]! <= "9") i += 1;
  }
  return i;
}

function markJsonKeys(tokens: readonly JsonCodeToken[]): JsonCodeToken[] {
  const out: JsonCodeToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "string") {
      out.push(token);
      continue;
    }
    let j = i + 1;
    while (j < tokens.length && tokens[j]?.kind === "space") j += 1;
    out.push(
      tokens[j]?.kind === "punct" && tokens[j]?.text === ":"
        ? { kind: "key", text: token.text }
        : token,
    );
  }
  return out;
}

export function splitTokenLines(tokens: readonly JsonCodeToken[]): JsonCodeToken[][] {
  const lines: JsonCodeToken[][] = [[]];
  for (const token of tokens) {
    if (token.kind !== "space" || !token.text.includes("\n")) {
      lines[lines.length - 1]!.push(token);
      continue;
    }
    const parts = token.text.split("\n");
    for (let p = 0; p < parts.length; p += 1) {
      const piece = parts[p]!;
      if (piece.length > 0) lines[lines.length - 1]!.push({ kind: "space", text: piece });
      if (p < parts.length - 1) lines.push([]);
    }
  }
  return lines;
}

export function tokenHtml(token: JsonCodeToken): string {
  const text = escapeHtml(token.text);
  switch (token.kind) {
    case "key":
      return `<span class="k">${text}</span>`;
    case "string":
      return `<span class="s">${text}</span>`;
    case "number":
      return `<span class="m">${text}</span>`;
    case "literal":
      return `<span class="l">${text}</span>`;
    case "punct":
      return `<span class="p">${text}</span>`;
    default:
      return text;
  }
}
