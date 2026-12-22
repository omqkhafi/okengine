/**
 * Route tree of the right rail: grouping and markup.
 *
 * @module
 */

import type { HttpGetNavSource, JsonCodeNavGroup, JsonCodeNavRoute } from "./options.ts";
import { pathParamNames, matchPathTemplate } from "./path-template.ts";
import { SECTION_GLYPH, authEditorHtml } from "./marks.ts";
import { escapeHtml } from "./tokens.ts";

/**
 * Static GET paths from HTTP bindings — no params, no `/_/` internals.
 *
 * @param bindings - Adopted app bindings
 */
export function httpGetNavPaths(bindings: readonly HttpGetNavSource[]): string[] {
  const paths = new Set<string>();
  for (const binding of bindings) {
    const trigger = binding.trigger;
    if (trigger.kind !== "http" || trigger.method !== "GET") continue;
    const path = trigger.path;
    if (!path || path.includes(":") || path.startsWith("/_/")) continue;
    paths.add(path);
  }
  return [...paths].sort(compareNavPath);
}

/**
 * Group HTTP routes by first path segment for the Routes rail.
 *
 * @param bindings - Adopted app bindings
 * @param request - Incoming request
 */
export function httpNavGroups(
  bindings: readonly HttpGetNavSource[],
  request: Request,
): JsonCodeNavGroup[] {
  const url = new URL(request.url);
  const raw = url.searchParams.has("raw");
  const byGroup = new Map<string, Map<string, JsonCodeNavRoute>>();
  for (const binding of bindings) {
    const trigger = binding.trigger;
    if (trigger.kind !== "http") continue;
    const method = trigger.method;
    const path = trigger.path;
    if (!method || !path || path.startsWith("/_/")) continue;
    const name = navGroupName(path);
    const key = `${method} ${path}`;
    const paramNames = pathParamNames(path);
    const navigable = method === "GET" && paramNames.length === 0;
    const matched = paramNames.length > 0 ? matchPathTemplate(path, url.pathname) : null;
    const group = byGroup.get(name) ?? new Map<string, JsonCodeNavRoute>();
    group.set(key, {
      method,
      path,
      href: navigable ? (raw ? `${path}?raw=1` : path) : null,
      current: method === "GET" && (url.pathname === path || matched !== null),
      paramNames,
    });
    byGroup.set(name, group);
  }
  return [...byGroup.entries()]
    .sort(([a], [b]) => compareNavPath(a === "/" ? "/" : `/${a}`, b === "/" ? "/" : `/${b}`))
    .map(([name, routes]) => ({
      name,
      routes: [...routes.values()].sort((left, right) => {
        const pathCmp = compareNavPath(left.path, right.path);
        return pathCmp !== 0 ? pathCmp : left.method.localeCompare(right.method);
      }),
    }));
}

function navGroupName(path: string): string {
  if (path === "/") return "/";
  return path.split("/").filter((seg) => seg.length > 0)[0] ?? "/";
}

function compareNavPath(a: string, b: string): number {
  if (a === "/") return -1;
  if (b === "/") return 1;
  return a.localeCompare(b);
}

export function navHtml(nav: readonly JsonCodeNavGroup[] | undefined): string {
  const groups = (nav ?? []).map(navGroupHtml).join("");
  const chev = `<span class="chev" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9.5 12 15.5 18 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
  const play = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M8 5.5v13l11-6.5L8 5.5Z" fill="currentColor"/></svg>`;
  const kvSection = (kind: string, label: string) =>
    `<details class="rail-acc" data-rail-section="${kind}">
  <summary class="rail-acc-sum">${chev}<span class="sec-ico">${SECTION_GLYPH[kind] ?? ""}</span><span>${label}</span></summary>
  <div class="rail-acc-body">
    <div class="kv-editor">
      <div class="kv-rows" data-slot="json-code-kv-rows" data-kv="${kind}"></div>
    </div>
  </div>
</details>`;
  return `<input class="rail-check" type="checkbox" id="json-code-rail">
<aside class="rail" data-slot="json-code-nav-panel" aria-label="Request">
  <header class="strip rail-toolbar">
    <p class="head">Request</p>
    <label class="copy" for="json-code-rail" aria-label="Collapse request" title="Collapse request">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 5.5 15.5 12 9 18.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </label>
  </header>
  <div class="rail-dock" data-slot="json-code-request-dock">
    <div class="strip rail-dock-strip">
      <span class="head">${play}<span>Request</span></span>
      <span class="grow"></span>
      <button type="button" class="token" data-slot="json-code-reset" title="Reset options to defaults">Reset</button>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" class="dock-send" data-slot="json-code-send" title="Send request">${play}Send</button>
    </div>
    <div class="rail-dock-body">
      ${kvSection("query", "Params")}
      ${kvSection("path", "Path")}
      <details class="rail-acc" data-rail-section="body">
        <summary class="rail-acc-sum">
          ${chev}<span class="sec-ico">${SECTION_GLYPH.body}</span><span>Body</span>
          <span class="grow"></span>
          <span class="body-mode-strip" role="group" aria-label="Body format">
            <button type="button" class="token is-on" data-slot="json-code-body-mode" data-mode="form" aria-pressed="true">Form</button>
            <button type="button" class="token" data-slot="json-code-body-mode" data-mode="json" aria-pressed="false">JSON</button>
          </span>
        </summary>
        <div class="rail-acc-body">
          <div class="kv-editor" data-slot="json-code-body-form">
            <div class="kv-rows" data-slot="json-code-kv-rows" data-kv="body"></div>
          </div>
          <div class="body-json-wrap" data-slot="json-code-body-json" hidden>
            <div class="body-json-editor" data-slot="json-code-body-editor">
              <pre class="body-json-hi" data-slot="json-code-body-hi" aria-hidden="true"></pre>
              <textarea class="body-json" data-slot="json-code-body-raw" spellcheck="false" autocomplete="off" aria-label="JSON body" placeholder='{"key":"value"}'></textarea>
            </div>
            <p class="body-json-error" data-slot="json-code-body-error" hidden role="alert"></p>
          </div>
        </div>
      </details>
      <details class="rail-acc" data-rail-section="headers">
        <summary class="rail-acc-sum">
          ${chev}<span class="sec-ico">${SECTION_GLYPH.headers}</span><span>Headers</span>
          <span class="grow"></span>
          <span class="body-mode-strip" role="group" aria-label="Request headers">
            <button type="button" class="token is-on" data-headers-mode="inherit" aria-pressed="true">Inherit</button>
            <button type="button" class="token" data-headers-mode="custom" aria-pressed="false">Custom</button>
          </span>
        </summary>
        <div class="rail-acc-body" data-headers-custom hidden>
          <div class="kv-editor">
            <div class="kv-rows" data-slot="json-code-kv-rows" data-kv="headers"></div>
          </div>
        </div>
      </details>
      <details class="rail-acc" data-rail-section="auth" data-auth-scope="request">
        <summary class="rail-acc-sum">${chev}<span class="sec-ico">${SECTION_GLYPH.auth}</span><span>Auth</span><span class="grow"></span><span class="body-mode-strip" role="group" aria-label="Request auth"><button type="button" class="token is-on" data-auth-mode="inherit" aria-pressed="true">Inherit</button><button type="button" class="token" data-auth-mode="custom" aria-pressed="false">Custom</button></span></summary>
        <div class="rail-acc-body" data-auth-custom hidden>
          ${authEditorHtml("request")}
        </div>
      </details>
      ${kvSection("cookies", "Cookies")}
    </div>
  </div>
  <div class="rail-nav" data-rail-section="routes">
    <input class="routes-check" type="checkbox" id="json-code-routes" checked>
    <p class="rail-sec-label">
      <span>Routes</span>
      <label class="copy routes-collapse" for="json-code-routes" aria-label="Collapse routes" title="Collapse routes">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 9.5 12 15.5 18 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </label>
      <label class="copy routes-expand" for="json-code-routes" aria-label="Expand routes" title="Expand routes">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 14.5 12 8.5 18 14.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </label>
    </p>
    <ul class="rail-list">${groups}</ul>
  </div>
</aside>
<label class="rail-thin" for="json-code-rail" aria-label="Expand request" title="Expand request">
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M15 5.5 8.5 12 15 18.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
  <span>Request</span>
</label>`;
}

function navGroupHtml(group: JsonCodeNavGroup): string {
  const leaves = group.routes.map(navRouteHtml).join("");
  const open = group.routes.some((route) => route.current) ? " open" : "";
  return `<li>
    <details${open}>
      <summary class="band">
        <span class="chev" aria-hidden="true"><svg width="12" height="12" viewBox="0 0 24 24" fill="none"><path d="M6 9.5 12 15.5 18 9.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span class="band-name">${escapeHtml(group.name)}</span>
      </summary>
      <ul class="cols">${leaves}</ul>
    </details>
  </li>`;
}

function navRouteHtml(route: JsonCodeNavRoute): string {
  const on = route.current ? " is-on" : "";
  const meta = `data-route-leaf data-method="${escapeHtml(route.method)}" data-path="${escapeHtml(route.path)}"`;
  const inner = `<span class="leaf-path">${escapeHtml(route.path)}</span><span class="leaf-type">${escapeHtml(route.method)}</span>`;
  if (route.href) {
    return `<li><a class="leaf${on}" ${meta} href="${escapeHtml(route.href)}">${inner}</a></li>`;
  }
  if (route.paramNames.length > 0) {
    return `<li><button type="button" class="leaf${on}" ${meta} data-param-template="${escapeHtml(route.path)}">${inner}</button></li>`;
  }
  return `<li><button type="button" class="leaf${on}" ${meta} data-route-options="1">${inner}</button></li>`;
}
