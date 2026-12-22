/**
 * Browser GET → traces-language JSON page. Clients still get the envelope.
 */

import { jsonCodePageStyles } from "./json-code-block/page-styles.ts";
import { jsonCodeRailStyles } from "./json-code-block/rail-styles.ts";
import { jsonCodeBodyScript } from "./json-code-block/script-body.ts";
import { jsonCodeEditorsScript } from "./json-code-block/script-editors.ts";
import { jsonCodeSendScript } from "./json-code-block/script-send.ts";
import { jsonCodeShellScript } from "./json-code-block/script-shell.ts";
import type {
  JsonCodeBlockRenderOptions,
  JsonCodeNavGroup,
  JsonCodeCache,
  JsonCodeAuth,
} from "./json-code-block/options.ts";
import {
  parseJsonValue,
  formatJson,
  tokenizeJson,
  splitTokenLines,
  tokenHtml,
  escapeHtml,
} from "./json-code-block/tokens.ts";
import {
  responseFieldRows,
  responsePaneHtml,
  responseViewToggleHtml,
  jsonCodeResponseHeaders,
} from "./json-code-block/response-pane.ts";
import {
  statusTone,
  GLYPH,
  latencyHtml,
  cacheHtml,
  authHtml,
  authEditorHtml,
  methodTone,
  methodGlyph,
} from "./json-code-block/marks.ts";
import { navHtml } from "./json-code-block/nav.ts";
import {
  shouldRenderJsonCodeBlock,
  rawHrefFromRequest,
  prettyHrefFromRequest,
} from "./json-code-block/request.ts";

export { jsonCodeAuthFrom } from "./json-code-block/options.ts";
export type {
  JsonCodeTokenKind,
  JsonCodeToken,
  JsonCodeBlockRenderOptions,
  JsonCodeCache,
  JsonCodeAuthKind,
  JsonCodeAuth,
  JsonCodeNavRoute,
  JsonCodeNavGroup,
  HttpGetNavSource,
} from "./json-code-block/options.ts";
export {
  pathParamNames,
  matchPathTemplate,
  fillPathTemplate,
} from "./json-code-block/path-template.ts";
export { escapeHtml, prettyJson, formatJson, tokenizeJson } from "./json-code-block/tokens.ts";
export {
  acceptQuality,
  prefersHtml,
  shouldRenderJsonCodeBlock,
  consoleUrlFromRequest,
  rawHrefFromRequest,
  prettyHrefFromRequest,
} from "./json-code-block/request.ts";
export { httpGetNavPaths, httpNavGroups } from "./json-code-block/nav.ts";
export { formatJsonCodeLatency, jsonCodeLatencyTone } from "./json-code-block/marks.ts";
export type { JsonCodeLatencyTone } from "./json-code-block/marks.ts";
export { jsonCodeResponseHeaders } from "./json-code-block/response-pane.ts";

/**
 * Full-bleed traces-language page for one JSON envelope.
 *
 * @param options - Envelope + chrome
 */
export function renderJsonCodeBlockHtml(options: JsonCodeBlockRenderOptions): string {
  const compact = options.compact === true;
  const parsed = parseJsonValue(options.json);
  const fieldRows = parsed === undefined ? null : responseFieldRows(parsed);
  const hasFields = fieldRows !== null && fieldRows.length > 0;
  const view = compact ? "raw" : hasFields ? "fields" : "pretty";
  const code = formatJson(options.json, compact);
  const tokens = tokenizeJson(code);
  const lines = splitTokenLines(tokens);
  const title = `${options.method} ${options.path}`;
  const ok = options.status >= 200 && options.status < 300;
  const rows = lines
    .map((line, index) => {
      const n = index + 1;
      const inner = line.length === 0 ? " " : line.map(tokenHtml).join("");
      return `<span class="ln"><span class="n">${n}</span><span class="c${compact ? " wrap" : ""}">${inner}</span></span>`;
    })
    .join("");
  const responseHtml =
    hasFields && fieldRows ? responsePaneHtml(options, fieldRows, parsed, rows) : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${escapeHtml(title)} · ${escapeHtml(options.app)}</title>
<style>
${jsonCodePageStyles(ok ? "var(--ready)" : "var(--fail)")}
${jsonCodeRailStyles()}
</style>
</head>
<body>
  <main class="page" data-slot="json-code-block" data-state="complete" data-view="${view}" data-code-view="${compact ? "raw" : "pretty"}" data-status="${options.status}" data-method="${escapeHtml(options.method)}" data-path="${escapeHtml(options.path)}">
    <header class="strip">
      <span class="title">${escapeHtml(options.app)}</span>
      <span class="count st-${statusTone(options.status)}" data-slot="json-code-status">${GLYPH.dot}${options.status}</span>
      ${latencyHtml(options.latencyMs)}
      ${cacheHtml(options.cache)}
      ${authHtml(options.auth)}
      <span class="grow"></span>
      <button type="button" class="token" data-slot="json-code-global-auth" aria-expanded="false" aria-controls="json-code-global-panel" title="Global authentication"><span class="tok-ico">${GLYPH.key}</span>Auth</button>
      <button type="button" class="token" data-slot="json-code-global-headers" aria-expanded="false" aria-controls="json-code-global-panel" title="Global headers"><span class="tok-ico">${GLYPH.list}</span>Headers</button>
    </header>
    <div class="global-pop" id="json-code-global-panel" data-slot="json-code-global-panel" data-pane="auth" hidden>
      <div class="global-line" data-global-pane="auth" data-auth-scope="global">
        ${authEditorHtml("global")}
      </div>
      <div class="global-line" data-global-pane="headers" hidden>
        <div class="kv-editor">
          <div class="kv-rows" data-slot="json-code-kv-rows" data-kv="headers-global"></div>
        </div>
      </div>
    </div>
    <header class="strip">
      <span class="icon meth meth-${methodTone(options.method)}" data-slot="json-code-method-icon" aria-hidden="true">${methodGlyph(options.method)}</span>
      <span class="file"><span class="verb meth-${methodTone(options.method)}" data-slot="json-code-method">${escapeHtml(options.method)}</span><span class="file-path" data-slot="json-code-path">${escapeHtml(options.path)}</span></span>
      <span class="head kind">json</span>
      <span class="state">${ok ? "Ready" : options.status}</span>
      ${responseViewToggleHtml(hasFields, compact)}
      <button class="copy" type="button" data-slot="json-code-copy" aria-label="Copy code" title="Copy code">
        <svg data-copy width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="11" height="11" rx="1.5" stroke="currentColor" stroke-width="1.5"/><path d="M5 16V5.5A1.5 1.5 0 0 1 6.5 4H16" stroke="currentColor" stroke-width="1.5"/></svg>
        <svg data-done hidden width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12.5 9.2 17 19 7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </header>
    <div class="body">
      <div class="view">${responseHtml || `<pre>${rows}</pre>`}</div>
      ${navHtml(options.nav)}
    </div>
  </main>
  <textarea id="payload" hidden>${escapeHtml(code)}</textarea>
  <script>
${jsonCodeShellScript(
  JSON.stringify({
    get: GLYPH.eye,
    query: GLYPH.search,
    post: GLYPH.plus,
    put: GLYPH.pencil,
    patch: GLYPH.pencil,
    delete: GLYPH.trash,
    head: GLYPH.file,
    options: GLYPH.sliders,
    other: GLYPH.file,
  }),
)}
${jsonCodeBodyScript()}
${jsonCodeEditorsScript()}
${jsonCodeSendScript()}
  </script>
</body>
</html>
`;
}

/**
 * Wrap a JSON GET response in the browser code-block page when Accept prefers HTML.
 *
 * @param request - Incoming request
 * @param response - Encoded envelope
 * @param app - Manifest app name
 * @param nav - Route groups for the right-rail tree
 * @param latencyMs - Handler elapsed time
 * @param cache - Wide-event cache dimension
 * @param auth - Auth principal that handled the request
 */
export async function asBrowserJsonCodeBlock(
  request: Request,
  response: Response,
  app: string,
  nav: readonly JsonCodeNavGroup[] = [],
  latencyMs?: number,
  cache: JsonCodeCache = "none",
  auth: JsonCodeAuth = { kind: "none" },
): Promise<Response> {
  if (!shouldRenderJsonCodeBlock(request, response)) return response;
  const json = await response.text();
  const url = new URL(request.url);
  const html = renderJsonCodeBlockHtml({
    json,
    status: response.status,
    method: request.method.toUpperCase(),
    path: url.pathname,
    app,
    rawHref: rawHrefFromRequest(request),
    prettyHref: prettyHrefFromRequest(request),
    compact: url.searchParams.has("raw"),
    nav,
    latencyMs,
    cache,
    auth,
    headers: jsonCodeResponseHeaders(response.headers),
  });
  const headers = new Headers(response.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.delete("content-length");
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept");
  else if (!/\baccept\b/i.test(vary)) headers.set("vary", `${vary}, Accept`);
  return new Response(html, { status: response.status, headers });
}
