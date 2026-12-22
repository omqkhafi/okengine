/**
 * When to serve the HTML page instead of the envelope, and the hrefs it links.
 *
 * @module
 */

import { CONSOLE_PORT } from "../types.ts";

/**
 * Best q-value for `type/subtype` in an Accept header (star ranges count).
 *
 * @param accept - Raw Accept header
 * @param type - Type (`text`, `application`)
 * @param subtype - Subtype (`html`, `json`)
 */
export function acceptQuality(accept: string, type: string, subtype: string): number {
  let best = 0;
  let found = false;
  for (const part of accept.split(",")) {
    const [rangeRaw, ...params] = part.split(";").map((s) => s.trim());
    const range = rangeRaw?.toLowerCase();
    if (!range) continue;
    let q = 1;
    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq === -1) continue;
      if (param.slice(0, eq).trim().toLowerCase() !== "q") continue;
      const parsed = Number(param.slice(eq + 1).trim());
      if (Number.isFinite(parsed)) q = parsed;
    }
    if (q < 0) q = 0;
    if (q > 1) q = 1;
    const [rType, rSub] = range.split("/");
    if (!rType || !rSub) continue;
    const exact = rType === type && rSub === subtype;
    const typeStar = rType === type && rSub === "*";
    const star = rType === "*" && rSub === "*";
    if (!exact && !typeStar && !star) continue;
    if (!found || q > best) best = q;
    found = true;
  }
  return found ? best : 0;
}

/**
 * True when `text/html` outranks `application/json` (browsers). Ties stay JSON.
 *
 * @param accept - Raw Accept header
 */
export function prefersHtml(accept: string | null): boolean {
  if (!accept?.trim()) return false;
  return acceptQuality(accept, "text", "html") > acceptQuality(accept, "application", "json");
}

/**
 * Whether this GET JSON response should become the browser code block.
 *
 * @param request - Incoming request
 * @param response - Encoded JSON envelope
 */
export function shouldRenderJsonCodeBlock(request: Request, response: Response): boolean {
  if (request.method.toUpperCase() !== "GET") return false;
  const url = new URL(request.url);
  if (url.pathname === "/_/ready" || url.pathname.startsWith("/_/")) return false;
  if (url.pathname.startsWith("/_oke/")) return false;
  if (url.searchParams.get("format") === "json") return false;
  if (!prefersHtml(request.headers.get("accept"))) return false;
  const ct = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  return ct === "application/json";
}

/**
 * Console URL on the same host as the app request.
 *
 * @param request - Incoming request
 */
export function consoleUrlFromRequest(request: Request): string {
  const url = new URL(request.url);
  const host = url.hostname.includes(":") ? `[${url.hostname}]` : url.hostname;
  return `${url.protocol}//${host}:${CONSOLE_PORT}`;
}

/**
 * `?raw=1` href that keeps other query params.
 *
 * @param request - Incoming request
 */
export function rawHrefFromRequest(request: Request): string {
  const url = new URL(request.url);
  url.searchParams.set("raw", "1");
  return `${url.pathname}${url.search}`;
}

/**
 * Pretty-view href — drops `raw`, keeps other query params.
 *
 * @param request - Incoming request
 */
export function prettyHrefFromRequest(request: Request): string {
  const url = new URL(request.url);
  url.searchParams.delete("raw");
  const search = url.searchParams.toString();
  return search.length > 0 ? `${url.pathname}?${search}` : url.pathname;
}
