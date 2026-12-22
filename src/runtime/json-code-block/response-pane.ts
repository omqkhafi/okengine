/**
 * Response panes: status line, field list and the view toggle.
 *
 * @module
 */

import { HTTP_FRAME_REDACTED, sensitiveHeader } from "../../kernel/http-frame.ts";
import { GLYPH } from "./marks.ts";
import type { JsonCodeBlockRenderOptions } from "./options.ts";
import { escapeHtml } from "./tokens.ts";

/** Scalar or container kind for one response field. */
type ResponseFieldKind = "string" | "number" | "boolean" | "null" | "object" | "array";

/** One expandable row in the response Fields view. */
interface ResponseFieldRow {
  readonly key: string;
  /** Path from the JSON root, for copy. */
  readonly path: readonly (string | number)[];
  readonly display: string;
  readonly kind: ResponseFieldKind;
  readonly children: readonly ResponseFieldRow[] | null;
}

const PREVIEW_FIELDS = 3;

const PREVIEW_SCALAR_MAX = 42;

const STATUS_REASON: Readonly<Record<number, string>> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  301: "Moved",
  302: "Found",
  304: "Not Modified",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

const FIELD_CHEV = `<span class="chev" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9.5 12 15.5 18 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;

const FIELD_COPY = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M5 16V5.5A1.5 1.5 0 0 1 6.5 4H16" stroke="currentColor" stroke-width="1.5"/></svg>`;

/**
 * Project a JSON value into field rows. Scalars and empty containers return null.
 *
 * @param value - Parsed response body or header map
 * @param path - Path from the root
 */
export function responseFieldRows(
  value: unknown,
  path: readonly (string | number)[] = [],
): readonly ResponseFieldRow[] | null {
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return value.map((item, index) => projectResponseField(String(index), item, [...path, index]));
  }
  if (value === null || typeof value !== "object") return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  return entries.map(([key, item]) => projectResponseField(key, item, [...path, key]));
}

/**
 * Short shape label for a body or container (`2 fields`, `5 items`).
 *
 * @param value - Parsed JSON value
 */
function responseShapeHint(value: unknown): string | null {
  if (Array.isArray(value)) {
    return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  }
  if (value !== null && typeof value === "object") {
    const n = Object.keys(value).length;
    return `${n} ${n === 1 ? "field" : "fields"}`;
  }
  return null;
}

/**
 * Compact byte size of the serialized body.
 *
 * @param json - Serialized JSON text
 */
function responseByteLabel(json: string): string {
  const bytes = new TextEncoder().encode(json).length;
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Fields / JSON control for the response header. Same pair as Console traces.
 *
 * @param hasFields - Whether the body can open as rows
 * @param compact - Compact JSON is the code view
 */
export function responseViewToggleHtml(hasFields: boolean, compact: boolean): string {
  if (!hasFields) return "";
  const fieldsOn = !compact;
  const token = (view: "fields" | "json", label: string, icon: string, on: boolean) =>
    `<button type="button" class="token${on ? " is-on" : ""}" data-response-view="${view}" aria-pressed="${on ? "true" : "false"}"><span class="tok-ico">${icon}</span>${label}</button>`;
  return `<span class="view-toggle" role="group" aria-label="Response view" data-slot="json-code-view-toggle">${token("fields", "Fields", GLYPH.list, fieldsOn)}${token("json", "JSON", GLYPH.braces, !fieldsOn)}</span>`;
}

/**
 * Status, response headers, and an expandable body — the Console response frame.
 *
 * @param options - Envelope + headers
 * @param rows - Projected body rows
 * @param value - Parsed body
 * @param bodyJson - Highlighted body, shown when the header is on JSON
 */
export function responsePaneHtml(
  options: JsonCodeBlockRenderOptions,
  rows: readonly ResponseFieldRow[],
  value: unknown,
  bodyJson: string,
): string {
  const tone = options.status >= 500 ? "err" : options.status >= 400 ? "warn" : "ok";
  const reason = STATUS_REASON[options.status] ?? "";
  const hint = [responseShapeHint(value), responseByteLabel(options.json)]
    .filter(Boolean)
    .join(" · ");
  const headers = jsonCodeResponseHeaders(options.headers);
  const headerRows = responseFieldRows(headers);
  const headerBlock =
    headerRows && headerRows.length > 0
      ? `<details class="resp-block" open><summary class="resp-label">${FIELD_CHEV}<span>Headers</span><span class="resp-hint">${headerRows.length} ${headerRows.length === 1 ? "field" : "fields"}</span></summary><ul class="fields" data-slot="json-code-response-headers">${fieldListHtml(headerRows)}</ul></details>`
      : "";
  return `<div class="resp" data-slot="json-code-response"><div class="resp-frame"><div class="resp-rail resp-${tone}" data-slot="json-code-response-rail"></div><div class="resp-main"><div class="resp-status" data-slot="json-code-response-status"><span class="resp-code ${tone}">${options.status}</span>${reason ? `<span class="resp-reason">${escapeHtml(reason)}</span>` : ""}</div>${headerBlock}<div class="resp-body" data-slot="json-code-response-body"><div class="resp-label"><span>Body</span>${hint ? `<span class="resp-hint">${escapeHtml(hint)}</span>` : ""}</div><ul class="fields" data-slot="json-code-fields">${fieldListHtml(rows)}</ul><pre>${bodyJson}</pre></div></div></div></div>`;
}

/**
 * Redacted response headers for the Fields view.
 *
 * @param headers - Outgoing response headers, before the page replaces the body
 */
export function jsonCodeResponseHeaders(
  headers: Headers | Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  const write = (key: string, value: string): void => {
    const name = key.toLowerCase();
    if (name === "content-length") return;
    out[name] = sensitiveHeader(name) ? HTTP_FRAME_REDACTED : value;
  };
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      write(key, value);
    });
    return out;
  }
  if (headers) {
    for (const [key, value] of Object.entries(headers)) write(key, value);
  }
  return out;
}

function projectResponseField(
  key: string,
  value: unknown,
  path: readonly (string | number)[],
): ResponseFieldRow {
  return {
    key,
    path,
    display: formatResponseField(value),
    kind: responseFieldKind(value),
    children: responseFieldRows(value, path),
  };
}

function responseFieldKind(value: unknown): ResponseFieldKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string":
      return "string";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "object":
      return "object";
    default:
      return "string";
  }
}

function formatResponseField(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  }
  if (typeof value === "object") return objectPreview(value as Record<string, unknown>);
  return typeof value;
}

/** Up to three short scalar fields, otherwise a count. */
function objectPreview(value: Record<string, unknown>): string {
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  const bits: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (bits.length >= PREVIEW_FIELDS) break;
    if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") continue;
    const text = typeof item === "string" ? item : String(item);
    if (text.length === 0 || text.length > PREVIEW_SCALAR_MAX) continue;
    bits.push(`${key}: ${text}`);
  }
  if (bits.length > 0) return bits.join(" · ");
  return `${keys.length} ${keys.length === 1 ? "field" : "fields"}`;
}

function fieldListHtml(rows: readonly ResponseFieldRow[]): string {
  return rows.map((row) => fieldRowHtml(row)).join("");
}

function fieldRowHtml(row: ResponseFieldRow): string {
  const depth = Math.max(0, row.path.length - 1);
  const tone =
    row.kind === "string"
      ? " s"
      : row.kind === "number"
        ? " m"
        : row.kind === "boolean"
          ? " l"
          : "";
  const copy = `<button type="button" class="field-copy" data-field-copy="${escapeHtml(JSON.stringify(row.path))}" aria-label="Copy ${escapeHtml(row.key)}">${FIELD_COPY}</button>`;
  const label = `<span class="field-key">${escapeHtml(row.key)}</span><span class="field-val${tone}${row.kind === "null" ? " is-null" : ""}">${escapeHtml(row.display)}</span><span class="field-kind">${row.kind}</span>`;
  if (row.children) {
    return `<li class="field" data-slot="json-code-field" data-kind="${row.kind}"><details><summary class="field-row" style="--depth:${depth}">${FIELD_CHEV}${label}</summary><ul class="field-kids">${fieldListHtml(row.children)}</ul></details>${copy}</li>`;
  }
  return `<li class="field" data-slot="json-code-field" data-kind="${row.kind}"><div class="field-row" style="--depth:${depth}"><span class="chev" aria-hidden="true"></span>${label}</div>${copy}</li>`;
}
