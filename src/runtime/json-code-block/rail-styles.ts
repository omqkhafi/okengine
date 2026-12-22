/**
 * Inline CSS of the JSON page: request rail, editors, route tree, token colors.
 *
 * @module
 */

/** Rail half of the page stylesheet. */
export function jsonCodeRailStyles(): string {
  return `.rail-nav {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  max-height: 45%;
  min-height: 0;
  overflow: auto;
  border-top: 1px solid var(--line);
}
.routes-check { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.rail-sec-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 2.5rem;
  margin: 0;
  padding: 0 .25rem 0 .5rem;
  flex-shrink: 0;
  border-bottom: 1px solid var(--line);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: var(--mute);
}
.routes-check:not(:checked) ~ .rail-list { display: none; }
.routes-check:not(:checked) ~ .rail-sec-label { border-bottom: 0; }
.routes-check:checked ~ .rail-sec-label .routes-expand { display: none; }
.routes-check:not(:checked) ~ .rail-sec-label .routes-collapse { display: none; }
.rail-dock {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.rail-dock-strip {
  justify-content: flex-start;
  gap: 0;
  border-bottom: 1px solid var(--line);
}
.rail-dock-strip .head {
  gap: .375rem;
  color: var(--ink);
}
.rail-dock-strip .head svg { color: var(--mute); }
.rail-dock-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
}
.dock-send {
  appearance: none;
  border: 0;
  margin: 0;
  height: 100%;
  padding: 0 .75rem;
  display: inline-flex;
  align-items: center;
  gap: .375rem;
  font: 600 10px/1 ui-sans-serif, system-ui, sans-serif;
  letter-spacing: .08em;
  text-transform: uppercase;
  background: color-mix(in oklab, var(--mute) 18%, transparent);
  color: var(--ink);
  cursor: pointer;
  flex-shrink: 0;
}
.dock-send:hover { background: var(--hover); }
.dock-send:focus-visible { outline: 2px solid var(--ink); outline-offset: -2px; }
.dock-send:disabled {
  opacity: 0.4;
  cursor: default;
}
.rail-acc {
  border-bottom: 1px solid var(--line);
  flex-shrink: 0;
}
.rail-acc[hidden] { display: none; }
.rail-acc-sum {
  display: flex;
  align-items: center;
  gap: .25rem;
  height: 2.5rem;
  padding: 0 .5rem 0 .25rem;
  cursor: pointer;
  list-style: none;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .08em;
  text-transform: uppercase;
  color: var(--mute);
  user-select: none;
}
.rail-acc-sum::-webkit-details-marker { display: none; }
.rail-acc-sum:hover { background: var(--hover); color: var(--ink); }
.rail-acc[open] > .rail-acc-sum { color: var(--ink); }
.rail-acc-sum .chev {
  display: grid;
  width: 1.5rem;
  height: 1.5rem;
  place-items: center;
  color: var(--mute);
}
.rail-acc:not([open]) > .rail-acc-sum .chev { transform: rotate(-90deg); }
.rail-acc-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.rail-acc-body[hidden] { display: none; }
.kv-editor {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.kv-editor[hidden],
[data-slot="json-code-body-form"][hidden] {
  display: none;
}
.kv-rows {
  min-height: 0;
  max-height: 10rem;
  overflow: auto;
}
.kv-row {
  display: flex;
  align-items: stretch;
  height: 2rem;
  border-bottom: 1px solid var(--line);
}
.kv-key, .kv-val {
  flex: 1;
  min-width: 0;
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--ink);
  font: 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: 0 .5rem;
  outline: none;
}
.kv-key { border-right: 1px solid var(--line); max-width: 42%; }
.kv-key:focus-visible, .kv-val:focus-visible { background: var(--hover); }
.kv-empty {
  margin: 0;
  padding: .75rem .5rem;
  font-size: 11px;
  color: var(--mute);
}
.auth-field {
  display: flex;
  align-items: stretch;
  height: 2rem;
  border-bottom: 1px solid var(--line);
}
.auth-lab {
  display: flex;
  align-items: center;
  width: 42%;
  max-width: 42%;
  flex-shrink: 0;
  padding: 0 .5rem;
  border-right: 1px solid var(--line);
  font: 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--mute);
}
.auth-field .kv-val { flex: 1; }
.auth-field .kv-val::-ms-reveal { display: none; }
.auth-reveal {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 2.5rem;
  border: 0;
  border-left: 1px solid var(--line);
  background: transparent;
  color: var(--mute);
  cursor: pointer;
}
.auth-reveal:hover { color: var(--ink); background: var(--hover); }
.auth-reveal .eye-shut { display: none; }
.auth-reveal[aria-pressed="true"] .eye-open { display: none; }
.auth-reveal[aria-pressed="true"] .eye-shut { display: block; }
.auth-in {
  display: inline-flex;
  align-items: stretch;
  flex: 1;
  min-width: 0;
}
.auth-pane[hidden] { display: none; }
.global-pop {
  display: flex;
  align-items: stretch;
  height: 2.5rem;
  flex-shrink: 0;
  background: var(--field);
  border-bottom: 1px solid var(--line);
}
.global-pop[hidden] { display: none; }
.global-line {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: stretch;
}
.global-line[hidden] { display: none; }
.global-pop .auth-editor,
.global-pop .auth-pane:not([hidden]) {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: stretch;
}
.global-pop .body-mode-strip { margin: 0; border-right: 1px solid var(--line); }
.global-pop .auth-pane[hidden],
.global-pop .kv-empty[hidden] { display: none; }
.global-pop .auth-field {
  flex: 1;
  height: auto;
  min-width: 8rem;
  border-bottom: 0;
}
.global-pop .auth-lab {
  width: auto;
  max-width: none;
  padding: 0 .75rem;
  color: color-mix(in oklab, var(--mute) 80%, transparent);
}
.global-pop .kv-empty {
  display: flex;
  align-items: center;
  flex: 1;
  margin: 0;
  padding: 0 .75rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.global-pop .kv-editor,
.global-pop .kv-rows {
  display: flex;
  flex: 1;
  min-width: 0;
  max-height: none;
  align-items: stretch;
  overflow-x: auto;
}
.global-pop .kv-row {
  flex: 1 0 18rem;
  height: auto;
  border-bottom: 0;
  border-right: 1px solid var(--line);
}
.global-pop .kv-row:last-child { border-right: 0; }
.body-mode-strip {
  display: inline-flex;
  align-items: stretch;
  align-self: stretch;
  height: 100%;
  flex-shrink: 0;
  margin-inline-end: -.5rem;
}
.body-mode-strip .token {
  height: 100%;
}
.body-json-wrap {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.body-json-wrap[hidden] { display: none; }
.body-json-editor {
  position: relative;
  max-height: 14rem;
  overflow: auto;
  border-bottom: 1px solid var(--line);
}
.body-json-editor:focus-within { background: var(--hover); }
.body-json-editor.is-bad { box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--fail) 55%, transparent); }
.body-json-hi {
  position: absolute;
  inset: 0 auto auto 0;
  width: 100%;
  margin: 0;
  padding: .5rem;
  border: 0;
  font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
  color: var(--mute);
  pointer-events: none;
  overflow: hidden;
}
.body-json {
  position: relative;
  z-index: 1;
  display: block;
  appearance: none;
  border: 0;
  margin: 0;
  min-height: 8rem;
  width: 100%;
  resize: vertical;
  background: transparent;
  color: transparent;
  caret-color: var(--ink);
  font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
  padding: .5rem;
  outline: none;
  overflow: hidden;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.body-json::placeholder { color: var(--mute); }
.body-json-error {
  margin: 0;
  padding: .375rem .5rem .5rem;
  font-size: 11px;
  color: var(--fail);
  border-top: 1px solid var(--line);
}
.body-json-error[hidden] { display: none; }
.rail-list { margin: 0; padding: 0; overflow: auto; list-style: none; flex: 1; min-height: 0; }
.band {
  display: flex;
  align-items: center;
  gap: .25rem;
  width: 100%;
  padding: .375rem .5rem .375rem .25rem;
  cursor: pointer;
  list-style: none;
}
.band::-webkit-details-marker { display: none; }
.band:hover { background: var(--hover); }
.chev {
  display: grid;
  width: 1.5rem;
  height: 1.5rem;
  place-items: center;
  color: var(--mute);
}
details.rail-acc:not([open]) > .rail-acc-sum .chev,
details:not(.rail-acc):not([open]) .chev { transform: rotate(-90deg); }
.band-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--ink);
}
.cols {
  margin: 0 0 0 .75rem;
  padding: 0;
  list-style: none;
  border-left: 1px solid var(--line);
}
.leaf {
  position: relative;
  display: flex;
  align-items: center;
  gap: .375rem;
  width: 100%;
  padding: .25rem .5rem;
  text-decoration: none;
  color: var(--mute);
  appearance: none;
  border: 0;
  background: transparent;
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.leaf:hover { background: var(--hover); color: var(--ink); }
.leaf.is-on { background: oklch(0.25 0.006 286.033 / 0.7); color: var(--ink); }
.leaf.is-on::before {
  content: "";
  position: absolute;
  inset-block: 0;
  left: 0;
  width: 2px;
  background: oklch(0.685 0.148 237);
}
.leaf-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font: 10px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.leaf-type {
  margin-left: auto;
  flex-shrink: 0;
  font: 9px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .06em;
  text-transform: uppercase;
  color: color-mix(in oklab, var(--mute) 70%, transparent);
}
.leaf[data-method="GET"] .leaf-type,
.leaf[data-method="QUERY"] .leaf-type { color: var(--ready); }
.leaf[data-method="POST"] .leaf-type { color: oklch(0.746 0.16 232.661); }
.leaf[data-method="PUT"] .leaf-type { color: oklch(0.828 0.189 84.429); }
.leaf[data-method="PATCH"] .leaf-type { color: oklch(0.78 0.14 300); }
.leaf[data-method="DELETE"] .leaf-type { color: var(--fail); }
.rail-thin {
  display: none;
  width: 1.75rem;
  flex-shrink: 0;
  flex-direction: column;
  align-items: center;
  gap: .5rem;
  padding: .5rem 0;
  border-left: 1px solid var(--line);
  color: var(--mute);
  text-decoration: none;
  cursor: pointer;
}
.rail-thin:hover { background: var(--hover); color: var(--ink); }
.rail-thin span {
  font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: .08em;
  text-transform: uppercase;
  writing-mode: vertical-rl;
}
.rail-check:not(:checked) ~ .rail { display: none; }
.rail-check:not(:checked) ~ .rail-thin { display: flex; }
@media (prefers-color-scheme: light) {
  .leaf.is-on { background: oklch(0.967 0.001 286.375 / 0.7); }
  .leaf[data-method="GET"] .leaf-type,
  .leaf[data-method="QUERY"] .leaf-type { color: oklch(0.55 0.14 163); }
  .leaf[data-method="POST"] .leaf-type { color: oklch(0.5 0.12 230); }
  .leaf[data-method="PUT"] .leaf-type { color: oklch(0.55 0.14 75); }
  .leaf[data-method="PATCH"] .leaf-type { color: oklch(0.48 0.16 300); }
  .leaf[data-method="DELETE"] .leaf-type { color: oklch(0.55 0.2 22); }
}
pre {
  margin: 0;
  font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.ln {
  display: grid;
  grid-template-columns: 2.75rem minmax(0, 1fr);
  min-height: 1.35rem;
}
.ln:hover { background: var(--hover); }
.n {
  user-select: none;
  padding-right: .75rem;
  text-align: right;
  color: color-mix(in oklab, var(--mute) 70%, transparent);
  font-variant-numeric: tabular-nums;
  border-right: 1px solid var(--line);
}
.c { padding: 0 1rem 0 .5rem; white-space: pre; }
.c.wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
.k { color: var(--key); }
.s { color: var(--str); }
.m { color: var(--num); }
.l { color: var(--lit); }
.p { color: var(--punct); }`;
}
