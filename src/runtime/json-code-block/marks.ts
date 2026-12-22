/**
 * Icons and header marks: method, status, latency, cache and auth.
 *
 * @module
 */

import { escapeHtml } from "./tokens.ts";
import type { JsonCodeCache, JsonCodeAuthKind, JsonCodeAuth } from "./options.ts";

/**
 * Compact latency for the browser JSON page header.
 *
 * @param ms - Elapsed milliseconds
 */
export function formatJsonCodeLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0μs";
  if (ms < 1) return `${Math.round(ms * 1_000)}μs`;
  if (ms < 1_000) {
    const rounded = Math.round(ms * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}ms` : `${rounded.toFixed(1)}ms`;
  }
  const seconds = ms / 1_000;
  const rounded = Math.round(seconds * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
}

/** Traces duration bands — same cutoffs as Console TraceRow. */
export type JsonCodeLatencyTone =
  | "fast"
  | "good"
  | "ok"
  | "elevated"
  | "warn"
  | "slow"
  | "bad"
  | "critical";

const LATENCY_TONE_BOUNDS = [
  { tone: "fast", belowMs: 10 },
  { tone: "good", belowMs: 50 },
  { tone: "ok", belowMs: 100 },
  { tone: "elevated", belowMs: 250 },
  { tone: "warn", belowMs: 500 },
  { tone: "slow", belowMs: 1_000 },
  { tone: "bad", belowMs: 5_000 },
] as const;

/**
 * Cool→hot latency tone — same bands as Console traces.
 *
 * @param ms - Elapsed milliseconds
 */
export function jsonCodeLatencyTone(ms: number): JsonCodeLatencyTone {
  if (!Number.isFinite(ms) || ms < 0) return "fast";
  for (const band of LATENCY_TONE_BOUNDS) {
    if (ms < band.belowMs) return band.tone;
  }
  return "critical";
}

/** Stroke icon, 14px, currentColor. */
function glyph(body: string, size = 14): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true">${body}</svg>`;
}

export const GLYPH = {
  clock: glyph(
    `<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.5"/><path d="M12 8v4.5l2.5 1.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  ),
  dot: glyph(`<circle cx="12" cy="12" r="3.25" fill="currentColor"/>`, 12),
  eye: glyph(
    `<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12Z" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="12" r="2.25" stroke="currentColor" stroke-width="1.5"/>`,
  ),
  plus: glyph(
    `<path d="M12 5.5v13M5.5 12h13" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  ),
  pencil: glyph(
    `<path d="M4 16.5V20h3.5L19 8.5 15.5 5 4 16.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`,
  ),
  trash: glyph(
    `<path d="M5 7.5h14M9.5 7.5V5.5h5v2M8 7.5l.7 12h6.6L16 7.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  file: glyph(
    `<path d="M7 3.5h7.2L19 8.2V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 7 20V3.5Z" stroke="currentColor" stroke-width="1.5"/><path d="M14 3.5V8h5" stroke="currentColor" stroke-width="1.5"/>`,
  ),
  sliders: glyph(
    `<path d="M4 8h16M4 16h16M9 6v4M16 14v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  ),
  search: glyph(
    `<circle cx="11" cy="11" r="5.5" stroke="currentColor" stroke-width="1.5"/><path d="M15.5 15.5 19.5 19.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  ),
  braces: glyph(
    `<path d="M9 5.5c-1.6 0-2.5 1-2.5 2.6v2.2c0 1-.5 1.5-1.7 1.7 1.2.2 1.7.7 1.7 1.7v2.2c0 1.6.9 2.6 2.5 2.6M15 5.5c1.6 0 2.5 1 2.5 2.6v2.2c0 1 .5 1.5 1.7 1.7-1.2.2-1.7.7-1.7 1.7v2.2c0 1.6-.9 2.6-2.5 2.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>`,
  ),
  cookie: glyph(
    `<circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.5"/><circle cx="9" cy="10" r=".9" fill="currentColor"/><circle cx="14" cy="9.5" r=".9" fill="currentColor"/><circle cx="13" cy="14" r=".9" fill="currentColor"/>`,
  ),
  list: glyph(
    `<path d="M9 7h10M9 12h10M9 17h10M5 7h.01M5 12h.01M5 17h.01" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>`,
  ),
  key: glyph(
    `<circle cx="8" cy="14" r="3.25" stroke="currentColor" stroke-width="1.5"/><path d="M11 12.2 19 4.5M16.2 4.5H19V7.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  route: glyph(
    `<path d="M5 19V7.5A2 2 0 0 1 7 5.5h5M12 5.5 15.5 9 12 12.5M15 12h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
} as const;

/** Accent class for an HTTP method. Matches Console traces. */
export function methodTone(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return "get";
    case "QUERY":
      return "query";
    case "POST":
      return "post";
    case "PUT":
      return "put";
    case "PATCH":
      return "patch";
    case "DELETE":
      return "delete";
    case "HEAD":
      return "head";
    case "OPTIONS":
      return "options";
    default:
      return "other";
  }
}

/** Glyph for an HTTP method. */
export function methodGlyph(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return GLYPH.eye;
    case "QUERY":
      return GLYPH.search;
    case "POST":
      return GLYPH.plus;
    case "PUT":
    case "PATCH":
      return GLYPH.pencil;
    case "DELETE":
      return GLYPH.trash;
    case "OPTIONS":
      return GLYPH.sliders;
    default:
      return GLYPH.file;
  }
}

export const SECTION_GLYPH: Readonly<Record<string, string>> = {
  query: GLYPH.sliders,
  body: GLYPH.braces,
  cookies: GLYPH.cookie,
  headers: GLYPH.list,
  auth: GLYPH.key,
  path: GLYPH.route,
};

/** Status accent: ok, redirect, client error, server error. */
export function statusTone(status: number): "ok" | "info" | "warn" | "err" {
  if (status >= 500) return "err";
  if (status >= 400) return "warn";
  if (status >= 300) return "info";
  return "ok";
}

export function latencyHtml(ms: number | undefined): string {
  if (ms === undefined) return "";
  const tone = jsonCodeLatencyTone(ms);
  const label = formatJsonCodeLatency(ms);
  return `<span class="count lat-${tone}" data-slot="json-code-latency" data-tone="${tone}" title="Latency">${GLYPH.clock}${escapeHtml(label)}</span>`;
}

const CACHE_MARK: Readonly<
  Record<JsonCodeCache, { readonly title: string; readonly text: string; readonly icon: string }>
> = {
  hit: {
    title: "Cache hit",
    text: "Hit",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>`,
  },
  miss: {
    title: "Cache miss",
    text: "Miss",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  },
  none: {
    title: "Cache not applicable",
    text: "None",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="7.5" stroke="currentColor" stroke-width="1.5"/><path d="M7 17 17 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  },
};

export function cacheHtml(cache: JsonCodeCache | undefined): string {
  const mark = CACHE_MARK[cache ?? "none"];
  return `<span class="count cache cache-${cache ?? "none"}" data-slot="json-code-cache" data-cache="${cache ?? "none"}" title="${mark.title}">${mark.icon}${escapeHtml(mark.text)}</span>`;
}

const AUTH_MARK: Readonly<
  Record<JsonCodeAuthKind, { readonly title: string; readonly text: string; readonly icon: string }>
> = {
  none: {
    title: "Unauthenticated",
    text: "None",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="8" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M5 19.5c1.8-3.2 4-4.8 7-4.8s5.2 1.6 7 4.8M4 4l16 16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  },
  public: {
    title: "Public — intentionally unauthenticated",
    text: "Public",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke="currentColor" stroke-width="1.5"/><path d="M4 12h16M12 4c2.5 2.8 2.5 13.2 0 16M12 4c-2.5 2.8-2.5 13.2 0 16" stroke="currentColor" stroke-width="1.5"/></svg>`,
  },
  user: {
    title: "Authenticated user",
    text: "User",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="8" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M5 19.5c1.8-3.2 4-4.8 7-4.8s5.2 1.6 7 4.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  },
  key: {
    title: "API key",
    text: "Key",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="8" cy="14" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M11 12.5 19 4.5M16.5 4.5h3v3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  },
  operator: {
    title: "Operator",
    text: "Operator",
    icon: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.5 19 7v5c0 4.5-2.9 7.8-7 9-4.1-1.2-7-4.5-7-9V7l7-3.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>`,
  },
};

export function authHtml(auth: JsonCodeAuth | undefined): string {
  const value = auth ?? { kind: "none" as const };
  const mark = AUTH_MARK[value.kind];
  const label =
    value.kind === "user" || value.kind === "key" || value.kind === "operator"
      ? value.id?.trim() || mark.text
      : mark.text;
  const title =
    value.id && (value.kind === "user" || value.kind === "key" || value.kind === "operator")
      ? `${mark.title} · ${value.id}`
      : mark.title;
  return `<span class="count auth auth-${value.kind}" data-slot="json-code-auth" data-auth="${value.kind}" title="${escapeHtml(title)}">${mark.icon}<span class="auth-label">${escapeHtml(label)}</span></span>`;
}

function authSwitchHtml(): string {
  const opt = (type: string, text: string) =>
    `<button type="button" class="token${type === "none" ? " is-on" : ""}" data-auth-type="${type}" aria-pressed="${type === "none" ? "true" : "false"}">${text}</button>`;
  return `<span class="body-mode-strip" role="group" aria-label="Authorization">${opt("none", "No")}${opt("bearer", "Bearer")}${opt("basic", "Basic")}${opt("apikey", "API")}</span>`;
}

const AUTH_EYE = `<svg class="eye-open" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12Z" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="12" r="2.5" stroke="currentColor" stroke-width="1.5"/></svg><svg class="eye-shut" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 4.5 21 19.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M9.2 6.9A11 11 0 0 1 12 6.5c6 0 9.5 5.5 9.5 5.5a17 17 0 0 1-3.4 3.7M6.1 8.2C3.9 9.7 2.5 12 2.5 12S6 17.5 12 17.5c1.1 0 2.1-.2 3.1-.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;

/** Masked credential input. The value stays for this tab; a refresh clears it. */
function secretInput(name: string, placeholder: string): string {
  return `<input class="kv-val" type="password" data-auth-field="${name}" spellcheck="false" autocomplete="off" placeholder="${placeholder}" /><button type="button" class="auth-reveal" data-auth-reveal aria-pressed="false" aria-label="Show secret">${AUTH_EYE}</button>`;
}

export function authEditorHtml(scope: "request" | "global"): string {
  const none =
    scope === "global"
      ? "No global credentials. Each request uses its own Authorization."
      : "No credentials on this request.";
  const switchRow =
    scope === "global" ? authSwitchHtml() : `<div class="strip">${authSwitchHtml()}</div>`;
  return `<div class="auth-editor" data-slot="json-code-auth-editor">
    ${switchRow}
    <p class="kv-empty" data-auth-pane="none">${none}</p>
    <div class="auth-pane" data-auth-pane="bearer" hidden>
      <label class="auth-field"><span class="auth-lab">Token</span>${secretInput("token", "Token")}</label>
    </div>
    <div class="auth-pane" data-auth-pane="basic" hidden>
      <label class="auth-field"><span class="auth-lab">Username</span><input class="kv-val" data-auth-field="username" spellcheck="false" autocomplete="off" placeholder="Username" /></label>
      <label class="auth-field"><span class="auth-lab">Password</span>${secretInput("password", "Password")}</label>
    </div>
    <div class="auth-pane" data-auth-pane="apikey" hidden>
      <label class="auth-field"><span class="auth-lab">Key</span><input class="kv-val" data-auth-field="key" spellcheck="false" autocomplete="off" placeholder="X-Api-Key" /></label>
      <label class="auth-field"><span class="auth-lab">Value</span>${secretInput("value", "Value")}</label>
      <div class="auth-field">
        <span class="auth-lab">Add to</span>
        <span class="auth-in" role="group" aria-label="API key location">
          <button type="button" class="token is-on" data-auth-in="header" aria-pressed="true">Header</button>
          <button type="button" class="token" data-auth-in="query" aria-pressed="false">Query</button>
        </span>
      </div>
    </div>
  </div>`;
}
