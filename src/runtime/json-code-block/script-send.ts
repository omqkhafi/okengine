/**
 * Inline script of the JSON page, part 4: sending, navigation, copy and listeners.
 *
 * @module
 */

/** Source text of this part of the page script. */
export function jsonCodeSendScript(): string {
  return `    function escHtmlText(value) {
      return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    async function navigate(url, headers, init) {
      const opts = init && typeof init === "object" ? init : {};
      try {
        const res = await fetch(url, {
          credentials: "same-origin",
          ...opts,
          headers,
        });
        const text = await res.text();
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("text/html")) {
          document.open();
          document.write(text);
          document.close();
          return;
        }
        let display = text;
        try { display = JSON.stringify(JSON.parse(text), null, 2); } catch {}
        document.open();
        document.write(
          "<!doctype html><html lang=\\"en\\"><head><meta charset=\\"utf-8\\"><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>" +
            escHtmlText(String(res.status)) +
            "</title><style>body{margin:0;background:#111;color:#eee;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;padding:1rem;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><pre>" +
            escHtmlText(display) +
            "</pre></body></html>",
        );
        document.close();
      } catch {
        const method = String(opts.method || "GET").toUpperCase();
        if (method === "GET" || method === "HEAD") location.assign(url);
      }
    }

    function persistOptions() {
      writeCookies(collectKv("cookies"));
      savePairs(
        HEADERS_KEY,
        collectKv("headers").filter((p) => p.key.toLowerCase() !== "authorization"),
      );
      savePairs(
        HEADERS_GLOBAL_KEY,
        collectKv("headers-global").filter((p) => p.key.toLowerCase() !== "authorization"),
      );
      persistAuth("request");
      persistAuth("global");
      savePairs(QUERY_KEY, collectKv("query"));
      savePairs(BODY_FORM_KEY, collectKv("body"));
      if (bodyRaw) sessionStorage.setItem(BODY_JSON_KEY, bodyRaw.value);
      sessionStorage.setItem(BODY_MODE_KEY, bodyMode());
      const pathPairs = collectKv("path");
      if (pathPairs.length > 0) savePairs(PATH_KEY, pathPairs);
    }

    function resolveSendUrl() {
      const template = sessionStorage.getItem(PATH_TEMPLATE_KEY) || "";
      const names = pathNames(template);
      if (names.length > 0) {
        const values = Object.fromEntries(loadPairs(PATH_KEY).map((p) => [p.key, p.value]));
        const filled = fillPath(template, values);
        if (!filled) return null;
        return buildQueryUrl(filled);
      }
      const path = page.getAttribute("data-path") || location.pathname;
      return buildQueryUrl(path);
    }

    async function sendRequest() {
      persistOptions();
      const url = resolveSendUrl();
      if (!url) {
        openSection("path");
        renderKv("path");
        return;
      }
      const payloadBody = buildRequestBody();
      if (!payloadBody.ok) {
        setBodyError(payloadBody.error || "Invalid body");
        syncBodyMode("json");
        openSection("body");
        return;
      }
      setBodyError("");
      let method = currentMethod();
      if (!payloadBody.empty && !methodAllowsBody(method)) method = "POST";
      if (payloadBody.empty && !methodAllowsBody(method)) {
        // GET-style send — no body on the wire
        sendBtn.disabled = true;
        try {
          await navigate(url, requestHeaders());
        } finally {
          sendBtn.disabled = false;
        }
        return;
      }
      sendBtn.disabled = true;
      try {
        const headers = requestHeaders(payloadBody.empty ? undefined : payloadBody.contentType);
        await navigate(url, headers, {
          method,
          ...(payloadBody.empty ? {} : { body: payloadBody.body }),
        });
      } finally {
        sendBtn.disabled = false;
      }
    }

    function resetOptions() {
      savePairs(HEADERS_KEY, [{ key: "accept", value: ACCEPT }]);
      sessionStorage.setItem(HEADERS_MODE_KEY, "inherit");
      sessionStorage.setItem(AUTH_KEY, JSON.stringify(emptyAuth()));
      const pairs = [];
      for (const [key, value] of new URLSearchParams(location.search)) pairs.push({ key, value });
      savePairs(QUERY_KEY, pairs);
      savePairs(BODY_FORM_KEY, []);
      sessionStorage.setItem(BODY_JSON_KEY, "");
      sessionStorage.setItem(BODY_MODE_KEY, "form");
      const template = sessionStorage.getItem(PATH_TEMPLATE_KEY) || "";
      if (pathNames(template).length > 0) {
        savePairs(PATH_KEY, pathNames(template).map((n) => ({ key: n, value: "" })));
      }
      for (const kind of ["cookies", "headers", "query", "path", "body"]) renderKv(kind);
      paintHeadersMode("inherit");
      fillAuth("request");
      syncBodyMode("form");
      syncPathChapter();
    }

    function pathValuesFilled(template) {
      const names = pathNames(template);
      if (names.length === 0) return false;
      const stored = Object.fromEntries(loadPairs(PATH_KEY).map((p) => [p.key, p.value]));
      return names.every((n) => (stored[n] || "").trim().length > 0);
    }

    function authHasCredentials(auth) {
      if (auth.type === "bearer") return auth.token.trim().length > 0;
      if (auth.type === "basic") return Boolean(auth.username || auth.password);
      if (auth.type === "apikey") return auth.key.trim().length > 0;
      return false;
    }

    /** Address-bar loads omit sessionStorage credentials. Replay a 401 once. */
    function replayStoredAuth() {
      const status = Number(page.getAttribute("data-status") || "0");
      if (status !== 401) {
        try { sessionStorage.removeItem("oke:json-code:auth-replay"); } catch {}
        return;
      }
      const auth = effectiveAuth();
      if (!authHasCredentials(auth)) return;
      const method = (page.getAttribute("data-method") || "GET").toUpperCase();
      const path = page.getAttribute("data-path") || location.pathname;
      const stamp = [
        method, path, location.search, auth.type, auth.token, auth.username,
        auth.password, auth.key, auth.value, auth.in,
      ].join("\\0");
      try {
        if (sessionStorage.getItem("oke:json-code:auth-replay") === stamp) return;
        sessionStorage.setItem("oke:json-code:auth-replay", stamp);
      } catch {
        return;
      }
      rememberMethod(method, path);
      void sendRequest();
    }

    ensureSeeds();
    forgetSecretsOnReload();
    for (const kind of ["cookies", "headers", "headers-global", "query", "path", "body"]) renderKv(kind);
    paintHeadersMode(headersMode());
    fillAuth("request");
    fillAuth("global");
    syncBodyMode(bodyMode());
    syncPathChapter();
    replayStoredAuth();
    const saved = sessionStorage.getItem(SECTION_KEY) || "";
    if (SECTIONS.includes(saved)) openSection(saved);

    if (resetBtn) resetBtn.addEventListener("click", () => resetOptions());
    sendBtn.addEventListener("click", () => void sendRequest());
    for (const el of bodyModeBtns) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = el.getAttribute("data-mode") || "form";
        if (mode === "json" && bodyRaw) {
          savePairs(BODY_FORM_KEY, collectKv("body"));
        } else if (bodyRaw) {
          sessionStorage.setItem(BODY_JSON_KEY, bodyRaw.value);
        }
        syncBodyMode(mode);
      });
    }
    for (const el of document.querySelectorAll("[data-auth-reveal]")) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const field = el.closest(".auth-field");
        const input = field ? field.querySelector("input") : null;
        if (!input) return;
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        el.setAttribute("aria-pressed", show ? "true" : "false");
        el.setAttribute("aria-label", show ? "Hide secret" : "Show secret");
      });
    }
    for (const el of document.querySelectorAll("[data-headers-mode]")) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = el.getAttribute("data-headers-mode") === "custom" ? "custom" : "inherit";
        sessionStorage.setItem(HEADERS_MODE_KEY, mode);
        paintHeadersMode(mode);
        if (mode === "custom") renderKv("headers");
      });
    }
    for (const el of document.querySelectorAll("[data-auth-mode]")) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const root = el.closest("[data-auth-scope]");
        if (!root) return;
        for (const btn of root.querySelectorAll("[data-auth-mode]")) {
          const on = btn === el;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        const custom = root.querySelector("[data-auth-custom]");
        if (custom) custom.hidden = el.getAttribute("data-auth-mode") !== "custom";
        persistAuth(root.getAttribute("data-auth-scope") || "request");
      });
    }
    for (const el of document.querySelectorAll("[data-auth-type]")) {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const root = el.closest("[data-auth-scope]");
        if (!root) return;
        for (const btn of root.querySelectorAll("[data-auth-type]")) {
          const on = btn === el;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        const type = el.getAttribute("data-auth-type") || "none";
        for (const pane of root.querySelectorAll("[data-auth-pane]")) {
          pane.hidden = pane.getAttribute("data-auth-pane") !== type;
        }
        persistAuth(root.getAttribute("data-auth-scope") || "request");
      });
    }
    if (bodyRaw) {
      bodyRaw.addEventListener("input", () => {
        sessionStorage.setItem(BODY_JSON_KEY, bodyRaw.value);
        refreshBodyHighlight({ soft: true });
      });
      bodyRaw.addEventListener("blur", () => prettyBodyJson());
      bodyRaw.addEventListener("scroll", () => {
        if (!bodyHi) return;
        bodyHi.style.transform = "translate(" + (-bodyRaw.scrollLeft) + "px," + (-bodyRaw.scrollTop) + "px)";
      });
    }

    for (const section of document.querySelectorAll(".rail-dock-body details[data-rail-section]")) {
      section.addEventListener("toggle", () => {
        if (!(section instanceof HTMLDetailsElement) || !section.open) return;
        const name = section.getAttribute("data-rail-section");
        if (!name) return;
        sessionStorage.setItem(SECTION_KEY, name);
        if (name === "auth") fillAuth("request");
        else if (name === "cookies" || name === "headers" || name === "query" || name === "path" || name === "body") {
          if (name === "body") syncBodyMode(bodyMode());
          else renderKv(name);
        }
      });
    }

    const globalPop = document.querySelector("[data-slot=json-code-global-panel]");
    const globalAuthBtn = document.querySelector("[data-slot=json-code-global-auth]");
    const globalHeadersBtn = document.querySelector("[data-slot=json-code-global-headers]");

    function paintGlobalHeaders() {
      if (!globalHeadersBtn) return;
      const n = loadPairs(HEADERS_GLOBAL_KEY).filter((p) => (p.key || "").trim() && String(p.key).toLowerCase() !== "authorization").length;
      globalHeadersBtn.classList.toggle("is-on", n > 0);
      globalHeadersBtn.title = n > 0 ? "Global headers · " + n : "Global headers";
    }

    function closeGlobal() {
      persistAuth("global");
      if (globalPop) globalPop.hidden = true;
      if (globalAuthBtn) globalAuthBtn.setAttribute("aria-expanded", "false");
      if (globalHeadersBtn) globalHeadersBtn.setAttribute("aria-expanded", "false");
    }

    function openGlobal(pane) {
      if (!globalPop) return;
      const same = !globalPop.hidden && globalPop.getAttribute("data-pane") === pane;
      if (same) {
        closeGlobal();
        return;
      }
      globalPop.hidden = false;
      globalPop.setAttribute("data-pane", pane);
      const authPane = globalPop.querySelector('[data-global-pane="auth"]');
      const headersPane = globalPop.querySelector('[data-global-pane="headers"]');
      if (authPane) authPane.hidden = pane !== "auth";
      if (headersPane) headersPane.hidden = pane !== "headers";
      if (globalAuthBtn) globalAuthBtn.setAttribute("aria-expanded", pane === "auth" ? "true" : "false");
      if (globalHeadersBtn) globalHeadersBtn.setAttribute("aria-expanded", pane === "headers" ? "true" : "false");
      if (pane === "headers") renderKv("headers-global");
      else fillAuth("global");
    }

    paintGlobalHeaders();
    if (globalAuthBtn) globalAuthBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openGlobal("auth");
    });
    if (globalHeadersBtn) globalHeadersBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openGlobal("headers");
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const t = e.target;
      if (!(t instanceof HTMLInputElement)) return;
      if (!t.closest(".rail-dock")) return;
      e.preventDefault();
      void sendRequest();
    });

    function selectRouteLeaf(leaf) {
      for (const node of document.querySelectorAll("a.leaf.is-on, button.leaf.is-on")) {
        node.classList.remove("is-on");
      }
      leaf.classList.add("is-on");
      const method = (leaf.getAttribute("data-method") || currentMethod()).toUpperCase();
      const path = leaf.getAttribute("data-path") || leaf.getAttribute("data-param-template") || currentPath();
      paintRequestLine(method, path);
      const title = document.querySelector("title");
      if (title) {
        const app = page.querySelector(".title")?.textContent || "";
        title.textContent = method + " " + path + (app ? " · " + app : "");
      }
    }

    document.addEventListener("input", (e) => {
      const t = e.target;
      if (!(t instanceof HTMLInputElement)) return;
      const authRoot = t.closest("[data-auth-scope]");
      if (authRoot) {
        persistAuth(authRoot.getAttribute("data-auth-scope") || "request");
        return;
      }
      if (t.closest('[data-kv="headers-global"]')) {
        savePairs(
          HEADERS_GLOBAL_KEY,
          collectKv("headers-global").filter((p) => p.key.toLowerCase() !== "authorization"),
        );
        paintGlobalHeaders();
      }
    });

    document.addEventListener("click", (e) => {
      const t = e.target;
      const el = t instanceof Element ? t : t && t.parentElement;
      if (!el) return;
      const authIn = el.closest("[data-auth-in]");
      if (authIn) {
        e.preventDefault();
        const root = authIn.closest("[data-auth-scope]");
        if (!root) return;
        for (const btn of root.querySelectorAll("[data-auth-in]")) {
          const on = btn === authIn;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        persistAuth(root.getAttribute("data-auth-scope") || "request");
        return;
      }
      if (globalPop && !globalPop.hidden && !el.closest("[data-slot=json-code-global-panel]") && !el.closest("[data-slot=json-code-global-auth]") && !el.closest("[data-slot=json-code-global-headers]")) {
        closeGlobal();
      }
      const paramLeaf = el.closest("button.leaf[data-param-template]");
      if (paramLeaf) {
        e.preventDefault();
        const template = paramLeaf.getAttribute("data-param-template") || "";
        rememberMethod(
          paramLeaf.getAttribute("data-method") || "GET",
          template,
        );
        sessionStorage.setItem(PATH_TEMPLATE_KEY, template);
        const names = pathNames(template);
        const stored = Object.fromEntries(loadPairs(PATH_KEY).map((p) => [p.key, p.value]));
        const next = names.map((n) => ({ key: n, value: stored[n] || "" }));
        savePairs(PATH_KEY, next);
        syncPathChapter();
        selectRouteLeaf(paramLeaf);
        openSection(pathValuesFilled(template) ? "query" : "path");
        return;
      }
      const optionsLeaf = el.closest("button.leaf[data-route-options]");
      if (optionsLeaf) {
        e.preventDefault();
        rememberMethod(
          optionsLeaf.getAttribute("data-method") || "POST",
          optionsLeaf.getAttribute("data-path") || page.getAttribute("data-path") || location.pathname,
        );
        sessionStorage.removeItem(PATH_TEMPLATE_KEY);
        syncPathChapter();
        selectRouteLeaf(optionsLeaf);
        openSection(methodAllowsBody(optionsLeaf.getAttribute("data-method")) ? "body" : "query");
        return;
      }
      const routeLeaf = el.closest("a.leaf[data-route-leaf][href]");
      if (routeLeaf) {
        e.preventDefault();
        rememberMethod(
          routeLeaf.getAttribute("data-method") || "GET",
          routeLeaf.getAttribute("data-path") || "",
        );
        sessionStorage.removeItem(PATH_TEMPLATE_KEY);
        syncPathChapter();
        selectRouteLeaf(routeLeaf);
        openSection(methodAllowsBody(routeLeaf.getAttribute("data-method")) ? "body" : "query");
        return;
      }
      const a = el.closest("a[data-nav][href]");
      if (!a || !a.getAttribute("href")) return;
      if (a.target === "_blank") return;
      e.preventDefault();
      const href = a.getAttribute("href") || "";
      let url = href;
      try {
        const u = new URL(href, location.origin);
        url = buildQueryUrl(u.pathname);
        if (href.includes("raw=1") || u.searchParams.has("raw")) {
          const params = new URLSearchParams(url.includes("?") ? url.slice(url.indexOf("?") + 1) : "");
          params.set("raw", "1");
          url = u.pathname + "?" + params.toString();
        }
      } catch {}
      void navigate(url, requestHeaders());
    });

    if (btn && payload) {
      btn.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(payload.value); } catch { payload.select(); document.execCommand("copy"); }
        btn.setAttribute("aria-label", "Copied");
        btn.title = "Copied";
        if (copyIcon) copyIcon.hidden = true;
        if (doneIcon) doneIcon.hidden = false;
        setTimeout(() => {
          btn.setAttribute("aria-label", "Copy code");
          btn.title = "Copy code";
          if (copyIcon) copyIcon.hidden = false;
          if (doneIcon) doneIcon.hidden = true;
        }, 1600);
      });
    }
  })();`;
}
