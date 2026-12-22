/**
 * Inline script of the JSON page, part 1: request line, view toggle, rail shell.
 *
 * @module
 */

/**
 * @param methodGlyphsJson - Method glyph SVGs as a JSON object literal
 */
export function jsonCodeShellScript(methodGlyphsJson: string): string {
  return `  (() => {
    const METHOD_GLYPH = ${methodGlyphsJson};
    function methodToneName(method) {
      switch (String(method || "").toUpperCase()) {
        case "GET": return "get";
        case "QUERY": return "query";
        case "POST": return "post";
        case "PUT": return "put";
        case "PATCH": return "patch";
        case "DELETE": return "delete";
        case "HEAD": return "head";
        case "OPTIONS": return "options";
        default: return "other";
      }
    }
    function paintRequestLine(method, path) {
      const tone = methodToneName(method);
      const verb = document.querySelector("[data-slot=json-code-method]");
      const icon = document.querySelector("[data-slot=json-code-method-icon]");
      const pathEl = document.querySelector("[data-slot=json-code-path]");
      if (verb) {
        verb.textContent = method;
        verb.className = "verb meth-" + tone;
      }
      if (icon) {
        icon.className = "icon meth meth-" + tone;
        icon.innerHTML = METHOD_GLYPH[tone] || METHOD_GLYPH.other;
      }
      if (pathEl) pathEl.textContent = path;
    }

    const HEADERS_KEY = "oke:json-code:headers";
    const HEADERS_MODE_KEY = "oke:json-code:headers-mode";
    const HEADERS_GLOBAL_KEY = "oke:json-code:headers-global";
    const AUTH_KEY = "oke:json-code:auth";
    const AUTH_GLOBAL_KEY = "oke:json-code:auth-global";
    const QUERY_KEY = "oke:json-code:query";
    const PATH_KEY = "oke:json-code:path";
    const PATH_TEMPLATE_KEY = "oke:json-code:path-template";
    const METHOD_KEY = "oke:json-code:method";
    const BODY_MODE_KEY = "oke:json-code:body-mode";
    const BODY_FORM_KEY = "oke:json-code:body-form";
    const BODY_JSON_KEY = "oke:json-code:body-json";
    const SECTION_KEY = "oke:json-code:rail-section";
    const ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
    const SECTIONS = ["query", "body", "cookies", "headers", "auth", "path"];
    const page = document.querySelector("[data-slot=json-code-block]");
    const railCheck = document.getElementById("json-code-rail");
    const resetBtn = document.querySelector("[data-slot=json-code-reset]");
    const sendBtn = document.querySelector("[data-slot=json-code-send]");
    const bodyFormHost = document.querySelector("[data-slot=json-code-body-form]");
    const bodyJsonHost = document.querySelector("[data-slot=json-code-body-json]");
    const bodyEditor = document.querySelector("[data-slot=json-code-body-editor]");
    const bodyHi = document.querySelector("[data-slot=json-code-body-hi]");
    const bodyRaw = document.querySelector("[data-slot=json-code-body-raw]");
    const bodyError = document.querySelector("[data-slot=json-code-body-error]");
    const bodyModeBtns = document.querySelectorAll("[data-slot=json-code-body-mode]");
    const btn = document.querySelector("[data-slot=json-code-copy]");
    const payload = document.getElementById("payload");
    document.querySelectorAll("[data-response-view]").forEach((el) => {
      el.addEventListener("click", () => {
        const next = el.getAttribute("data-response-view");
        if (!next || !page) return;
        page.setAttribute(
          "data-view",
          next === "fields" ? "fields" : page.getAttribute("data-code-view") || "pretty",
        );
        document.querySelectorAll("[data-response-view]").forEach((other) => {
          const on = other.getAttribute("data-response-view") === next;
          other.classList.toggle("is-on", on);
          other.setAttribute("aria-pressed", on ? "true" : "false");
        });
      });
    });
    document.addEventListener("click", (event) => {
      const copy = event.target instanceof Element ? event.target.closest("[data-field-copy]") : null;
      if (!copy || !payload) return;
      event.preventDefault();
      event.stopPropagation();
      let value;
      try {
        const path = JSON.parse(copy.getAttribute("data-field-copy") || "[]");
        value = JSON.parse(payload.value);
        for (const seg of path) value = value == null ? value : value[seg];
      } catch { return; }
      const text = typeof value === "string" ? value : JSON.stringify(value);
      navigator.clipboard.writeText(text).catch(() => {});
    });
    const copyIcon = btn?.querySelector("[data-copy]");
    const doneIcon = btn?.querySelector("[data-done]");
    if (!page || !sendBtn) return;

    function currentPath() {
      return page.getAttribute("data-path") || location.pathname;
    }

    function rememberMethod(method, path) {
      const m = String(method || "").toUpperCase();
      if (m) sessionStorage.setItem(METHOD_KEY, m);
      if (path) page.setAttribute("data-path", path);
      if (m) page.setAttribute("data-method", m);
    }

    function currentMethod() {
      return (
        sessionStorage.getItem(METHOD_KEY) ||
        page.getAttribute("data-method") ||
        "GET"
      ).toUpperCase();
    }

    function methodAllowsBody(method) {
      switch (String(method || "").toUpperCase()) {
        case "GET":
        case "HEAD":
        case "DELETE":
          return false;
        default:
          return true;
      }
    }

    function bodyMode() {
      const mode = sessionStorage.getItem(BODY_MODE_KEY);
      return mode === "json" ? "json" : "form";
    }

    function setBodyError(message) {
      if (!bodyError || !bodyRaw) return;
      if (!message) {
        bodyError.hidden = true;
        bodyError.textContent = "";
        if (bodyEditor) bodyEditor.classList.remove("is-bad");
        bodyRaw.classList.remove("is-bad");
        return;
      }
      bodyError.hidden = false;
      bodyError.textContent = message;
      if (bodyEditor) bodyEditor.classList.add("is-bad");
      bodyRaw.classList.add("is-bad");
    }
`;
}
