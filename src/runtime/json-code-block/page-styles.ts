/**
 * Inline CSS of the JSON page: theme, header strips, response panes.
 *
 * @module
 */

/**
 * @param stateColor - CSS color of the header state label
 */
export function jsonCodePageStyles(stateColor: string): string {
  return `:root {
  --field: oklch(0.141 0.005 285.823);
  --ink: oklch(0.985 0 0);
  --mute: oklch(0.705 0.015 286.067);
  --line: oklch(1 0 0 / 0.06);
  --hover: oklch(0.25 0.006 286.033 / 0.5);
  --ready: oklch(0.75 0.14 163);
  --fail: oklch(0.7 0.19 22);
  --key: oklch(0.78 0.1 230);
  --str: oklch(0.82 0.05 55);
  --num: oklch(0.8 0.04 80);
  --lit: oklch(0.78 0.09 250);
  --punct: oklch(0.78 0 0);
}
@media (prefers-color-scheme: light) {
  :root {
    --field: oklch(1 0 0);
    --ink: oklch(0.141 0.005 285.823);
    --mute: oklch(0.552 0.016 285.938);
    --line: oklch(0.141 0.005 285.823 / 0.12);
    --hover: oklch(0.967 0.001 286.375 / 0.7);
    --ready: oklch(0.55 0.14 163);
    --fail: oklch(0.58 0.22 25);
    --key: oklch(0.5 0.12 230);
    --str: oklch(0.5 0.1 45);
    --num: oklch(0.48 0.08 80);
    --lit: oklch(0.45 0.14 250);
    --punct: oklch(0.35 0 0);
  }
  .lat-fast { color: oklch(0.696 0.17 162.48); }
  .lat-good { color: oklch(0.596 0.145 163.225); }
  .lat-ok { color: oklch(0.648 0.2 131.684); }
  .lat-elevated { color: oklch(0.681 0.162 75.834); }
  .lat-warn { color: oklch(0.666 0.179 58.318); }
  .lat-slow { color: oklch(0.646 0.222 41.116); }
  .lat-critical { color: oklch(0.514 0.222 16.935); }
  .cache-hit { color: oklch(0.685 0.169 237.323); }
  .cache-miss { color: oklch(0.666 0.179 58.318); }
  .auth-user, .auth-key, .auth-operator { color: oklch(0.685 0.169 237.323); }
  .st-ok, .meth-get, .meth-query, .icon.meth-get, .icon.meth-query { color: oklch(0.55 0.14 163); }
  .st-info, .meth-post, .icon.meth-post { color: oklch(0.5 0.12 230); }
  .st-warn, .meth-put, .icon.meth-put { color: oklch(0.55 0.14 75); }
  .meth-patch, .icon.meth-patch { color: oklch(0.48 0.16 300); }
  .st-err, .meth-delete, .icon.meth-delete { color: oklch(0.55 0.2 22); }
  .rail-acc[data-rail-section="query"] { --sec: oklch(0.5 0.12 230); }
  .rail-acc[data-rail-section="body"] { --sec: oklch(0.55 0.14 75); }
  .rail-acc[data-rail-section="cookies"] { --sec: oklch(0.55 0.14 55); }
  .rail-acc[data-rail-section="headers"] { --sec: oklch(0.48 0.16 300); }
  .rail-acc[data-rail-section="auth"] { --sec: oklch(0.48 0.12 175); }
  .rail-acc[data-rail-section="path"] { --sec: oklch(0.48 0.12 250); }
  .token[data-slot="json-code-global-auth"] .tok-ico { color: oklch(0.48 0.12 175); }
  .token[data-slot="json-code-global-headers"] .tok-ico { color: oklch(0.48 0.16 300); }
  .view-toggle .token.is-on[data-response-view="fields"] .tok-ico { color: oklch(0.5 0.12 230); }
  .view-toggle .token.is-on[data-response-view="json"] .tok-ico { color: oklch(0.55 0.14 75); }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  height: 100svh;
  max-height: 100svh;
  overflow: hidden;
  background: var(--field);
  color: var(--ink);
}
body {
  display: flex;
  flex-direction: column;
  font: 13px/1.45 ui-sans-serif, system-ui, sans-serif;
}
.page { display: flex; flex-direction: column; height: 100%; position: relative; }
.strip {
  display: flex;
  align-items: stretch;
  height: 2.5rem;
  flex-shrink: 0;
  border-bottom: 1px solid var(--line);
}
.title {
  display: inline-flex;
  align-items: center;
  padding: 0 .5rem;
  font-size: .875rem;
  font-weight: 600;
  letter-spacing: -0.01em;
}
.count {
  display: inline-flex;
  align-items: center;
  gap: .3rem;
  padding: 0 .5rem;
  font-size: 10px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--mute);
}
.lat-fast { color: oklch(0.765 0.177 163.223); }
.lat-good { color: oklch(0.845 0.143 164.978); }
.lat-ok { color: oklch(0.841 0.238 128.85); }
.lat-elevated { color: oklch(0.852 0.199 91.936); }
.lat-warn { color: oklch(0.828 0.189 84.429); }
.lat-slow { color: oklch(0.75 0.183 55.934); }
.lat-bad { color: var(--fail); }
.lat-critical { color: oklch(0.712 0.194 13.428); }
.cache { gap: .25rem; }
.cache-hit { color: oklch(0.746 0.16 232.661); }
.cache-miss { color: oklch(0.828 0.189 84.429); }
.cache-none { color: color-mix(in oklab, var(--mute) 40%, transparent); }
.auth { gap: .25rem; max-width: 9rem; }
.auth-user, .auth-key, .auth-operator { color: oklch(0.746 0.16 232.661); }
.auth-public { color: var(--mute); }
.auth-none { color: color-mix(in oklab, var(--mute) 40%, transparent); }
.st-ok { color: var(--ready); }
.st-info { color: oklch(0.746 0.16 232.661); }
.st-warn { color: oklch(0.828 0.189 84.429); }
.st-err { color: var(--fail); }
.meth-get, .meth-query { color: var(--ready); }
.meth-post { color: oklch(0.746 0.16 232.661); }
.meth-put { color: oklch(0.828 0.189 84.429); }
.meth-patch { color: oklch(0.78 0.14 300); }
.meth-delete { color: var(--fail); }
.meth-head, .meth-options, .meth-other { color: var(--mute); }
.verb { font-weight: 600; }
.file-path { color: var(--ink); }
.kind { color: var(--str); }
.tok-ico, .sec-ico {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}
.rail-acc[data-rail-section="query"] { --sec: oklch(0.746 0.16 232.661); }
.rail-acc[data-rail-section="body"] { --sec: oklch(0.828 0.189 84.429); }
.rail-acc[data-rail-section="cookies"] { --sec: oklch(0.75 0.16 55); }
.rail-acc[data-rail-section="headers"] { --sec: oklch(0.78 0.13 300); }
.rail-acc[data-rail-section="auth"] { --sec: oklch(0.765 0.15 175); }
.rail-acc[data-rail-section="path"] { --sec: oklch(0.78 0.09 250); }
.sec-ico { color: var(--sec, var(--mute)); }
.token[data-slot="json-code-global-auth"] .tok-ico { color: oklch(0.765 0.15 175); }
.token[data-slot="json-code-global-headers"] .tok-ico { color: oklch(0.78 0.13 300); }
.view-toggle .token.is-on[data-response-view="fields"] .tok-ico { color: oklch(0.746 0.16 232.661); }
.view-toggle .token.is-on[data-response-view="json"] .tok-ico { color: oklch(0.828 0.189 84.429); }
.auth-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 6.5rem;
}
.grow { flex: 1; min-width: 0; }
.token {
  display: inline-flex;
  align-items: center;
  padding: 0 .5rem;
  font-size: 10px;
  font-weight: 500;
  gap: .3rem;
  letter-spacing: .08em;
  text-transform: uppercase;
  text-decoration: none;
  color: var(--mute);
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  font-family: inherit;
  height: 100%;
}
.token:hover { background: var(--hover); color: var(--ink); }
.token.is-on { color: var(--ink); }
.token[aria-expanded="true"] { color: var(--ink); }
.rail-acc .token.is-on { color: var(--sec, var(--ink)); }
.rail-acc[open] > .rail-acc-sum .sec-ico { color: var(--sec); }
.sep {
  width: 1px;
  align-self: stretch;
  flex-shrink: 0;
  background: var(--line);
}
.icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  color: var(--mute);
}
.icon.meth-get, .icon.meth-query { color: var(--ready); }
.icon.meth-post { color: oklch(0.746 0.16 232.661); }
.icon.meth-put { color: oklch(0.828 0.189 84.429); }
.icon.meth-patch { color: oklch(0.78 0.14 300); }
.icon.meth-delete { color: var(--fail); }
.file {
  display: inline-flex;
  align-items: center;
  gap: .4rem;
  min-width: 0;
  padding-right: .5rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.head {
  display: inline-flex;
  align-items: center;
  padding: 0 .5rem;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: var(--mute);
}
.state {
  display: inline-flex;
  align-items: center;
  margin-left: auto;
  padding: 0 .5rem;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: ${stateColor};
}
.copy {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--mute);
  min-width: 2rem;
  height: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  cursor: pointer;
}
.copy:hover { background: var(--hover); color: var(--ink); }
.copy:focus-visible { outline: 2px solid var(--ink); outline-offset: -2px; }
svg[hidden] { display: none !important; }
.body { display: flex; flex: 1; min-height: 0; }
.view { flex: 1; min-width: 0; min-height: 0; overflow: auto; }
.page[data-view="fields"] .resp-body > pre { display: none; }
.page:not([data-view="fields"]) .resp-body > .fields { display: none; }
.view-toggle { display: inline-flex; align-items: stretch; height: 100%; }
.resp { min-height: 100%; }
.resp-frame { display: flex; min-height: 100%; }
.resp-rail { width: 2px; flex-shrink: 0; }
.resp-rail.ok { background: var(--ready); }
.resp-rail.warn { background: oklch(0.8 0.12 80); }
.resp-rail.err { background: var(--fail); }
.resp-main { flex: 1; min-width: 0; }
.resp-status { display: flex; align-items: baseline; gap: .5rem; padding: .5rem .625rem; }
.resp-code { font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
.resp-code.ok { color: var(--ready); }
.resp-code.warn { color: oklch(0.8 0.12 80); }
.resp-code.err { color: var(--fail); }
.resp-reason { font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink); }
.resp-label {
  display: flex;
  align-items: center;
  gap: .375rem;
  min-height: 2rem;
  padding: 0 .5rem;
  border-top: 1px solid var(--line);
  font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: var(--mute);
  cursor: pointer;
}
.resp-label::-webkit-details-marker { display: none; }
.resp-hint {
  font-weight: 400;
  letter-spacing: 0;
  text-transform: none;
  color: color-mix(in oklab, var(--mute) 80%, transparent);
}
.resp-block { border: 0; }
.fields, .field-kids { margin: 0; padding: 0; list-style: none; }
.field { position: relative; border-bottom: 1px solid var(--line); }
.field-row {
  display: flex;
  align-items: flex-start;
  gap: .5rem;
  padding: .375rem 2rem .375rem calc(.625rem + var(--depth, 0) * .875rem);
}
.field-row:hover { background: var(--hover); }
summary.field-row { cursor: pointer; }
summary.field-row::-webkit-details-marker { display: none; }
details:not([open]) > summary .chev { transform: rotate(-90deg); }
.field-key {
  width: 7.5rem;
  flex-shrink: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font: 500 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--key);
}
.field-val {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--ink);
}
.field-val.is-null { color: var(--mute); font-style: italic; }
.field-kind {
  flex-shrink: 0;
  margin-top: .15rem;
  font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .06em;
  text-transform: uppercase;
  color: color-mix(in oklab, var(--mute) 70%, transparent);
}
.field-copy {
  position: absolute;
  top: .15rem;
  right: .15rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--mute);
  cursor: pointer;
  opacity: 0;
}
.field:hover > .field-copy, .field:focus-within > .field-copy { opacity: 1; }
.field-copy:hover { color: var(--ink); }
.rail-check { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.rail {
  display: flex;
  width: 22rem;
  flex-shrink: 0;
  flex-direction: column;
  overflow: hidden;
  border-left: 1px solid var(--line);
}
.rail-toolbar {
  justify-content: space-between;
  padding: 0 .25rem 0 .5rem;
  flex-shrink: 0;
}
.rail-toolbar .head {
  padding: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}`;
}
