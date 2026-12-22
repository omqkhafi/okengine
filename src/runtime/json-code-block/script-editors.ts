/**
 * Inline script of the JSON page, part 3: query, cookie, header, auth and path editors.
 *
 * @module
 */

/** Source text of this part of the page script. */
export function jsonCodeEditorsScript(): string {
  return `    function escAttr(value) {
      return String(value)
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    function loadPairs(key) {
      try {
        const raw = sessionStorage.getItem(key);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((p) => p && typeof p.key === "string");
      } catch {
        return [];
      }
    }

    function savePairs(key, pairs) {
      sessionStorage.setItem(key, JSON.stringify(pairs));
    }

    function readCookiePairs() {
      const raw = document.cookie || "";
      if (!raw.trim()) return [];
      return raw.split(";").map((part) => {
        const eq = part.indexOf("=");
        if (eq === -1) return { key: part.trim(), value: "" };
        let value = part.slice(eq + 1).trim();
        try { value = decodeURIComponent(value); } catch {}
        return { key: part.slice(0, eq).trim(), value };
      }).filter((p) => p.key);
    }

    function writeCookies(pairs) {
      const existing = new Set(readCookiePairs().map((p) => p.key));
      const next = new Set();
      for (const p of pairs) {
        const k = (p.key || "").trim();
        if (!k) continue;
        next.add(k);
        document.cookie = encodeURIComponent(k) + "=" + encodeURIComponent((p.value || "").trim()) + "; path=/";
      }
      for (const k of existing) {
        if (!next.has(k)) {
          document.cookie = encodeURIComponent(k) + "=; path=/; max-age=0";
        }
      }
    }

    function pathNames(template) {
      return String(template || "").split("/").filter((s) => s.startsWith(":") && s.length > 1).map((s) => s.slice(1));
    }

    function fillPath(template, values) {
      const parts = String(template || "").split("/");
      const out = [];
      for (const seg of parts) {
        if (seg.startsWith(":") && seg.length > 1) {
          const v = (values[seg.slice(1)] ?? "").trim();
          if (!v) return null;
          out.push(encodeURIComponent(v));
          continue;
        }
        out.push(seg);
      }
      return out.join("/");
    }

    function collectKv(kind) {
      const host = document.querySelector("[data-slot=json-code-kv-rows][data-kv=" + kind + "]");
      if (!host) return [];
      const out = [];
      for (const row of host.querySelectorAll(".kv-row")) {
        const key = (row.querySelector(".kv-key")?.value || "").trim();
        const value = row.querySelector(".kv-val")?.value || "";
        if (!key && !value.trim()) continue;
        if ((kind === "headers" || kind === "headers-global") && key.toLowerCase() === "authorization") continue;
        out.push({ key, value });
      }
      return out;
    }

    function renderKv(kind) {
      const host = document.querySelector("[data-slot=json-code-kv-rows][data-kv=" + kind + "]");
      if (!host) return;
      let pairs;
      if (kind === "cookies") {
        pairs = readCookiePairs();
      } else if (kind === "path") {
        const template = sessionStorage.getItem(PATH_TEMPLATE_KEY) || "";
        const names = pathNames(template);
        if (names.length === 0) {
          host.innerHTML = '<p class="kv-empty">Select a parameterized GET route</p>';
          return;
        }
        const stored = Object.fromEntries(loadPairs(PATH_KEY).map((p) => [p.key, p.value]));
        pairs = names.map((n) => ({ key: n, value: stored[n] || "" }));
      } else if (kind === "headers") {
        pairs = loadPairs(HEADERS_KEY).filter((p) => String(p.key).toLowerCase() !== "authorization");
        if (pairs.length === 0) pairs = [{ key: "accept", value: ACCEPT }];
      } else if (kind === "headers-global") {
        pairs = loadPairs(HEADERS_GLOBAL_KEY).filter((p) => String(p.key).toLowerCase() !== "authorization");
      } else if (kind === "body") {
        pairs = loadPairs(BODY_FORM_KEY);
      } else {
        pairs = loadPairs(QUERY_KEY);
      }
      pairs = pairs.concat([{ key: "", value: "" }]);
      host.innerHTML = pairs.map((p) =>
        '<div class="kv-row">' +
          '<input class="kv-key" spellcheck="false" autocomplete="off" placeholder="Key" value="' + escAttr(p.key) + '" />' +
          '<input class="kv-val" spellcheck="false" autocomplete="off" placeholder="Value" value="' + escAttr(p.value ?? "") + '" />' +
        "</div>"
      ).join("");
    }

    function ensureSeeds() {
      if (!sessionStorage.getItem(HEADERS_KEY)) {
        savePairs(HEADERS_KEY, [{ key: "accept", value: ACCEPT }]);
      }
      if (sessionStorage.getItem(HEADERS_MODE_KEY) !== "custom") {
        sessionStorage.setItem(HEADERS_MODE_KEY, "inherit");
      }
      if (!sessionStorage.getItem(HEADERS_GLOBAL_KEY)) savePairs(HEADERS_GLOBAL_KEY, []);
      if (!sessionStorage.getItem(AUTH_KEY)) sessionStorage.setItem(AUTH_KEY, JSON.stringify(emptyAuth()));
      if (!sessionStorage.getItem(AUTH_GLOBAL_KEY)) sessionStorage.setItem(AUTH_GLOBAL_KEY, JSON.stringify(emptyAuth()));
      if (!sessionStorage.getItem(QUERY_KEY)) {
        const pairs = [];
        for (const [key, value] of new URLSearchParams(location.search)) pairs.push({ key, value });
        savePairs(QUERY_KEY, pairs);
      }
      if (!sessionStorage.getItem(BODY_MODE_KEY)) sessionStorage.setItem(BODY_MODE_KEY, "form");
      if (!sessionStorage.getItem(BODY_FORM_KEY)) savePairs(BODY_FORM_KEY, []);
      if (!sessionStorage.getItem(BODY_JSON_KEY)) sessionStorage.setItem(BODY_JSON_KEY, "");
      if (!sessionStorage.getItem(METHOD_KEY)) {
        const m = (page.getAttribute("data-method") || "GET").toUpperCase();
        sessionStorage.setItem(METHOD_KEY, m);
      }
      const pathAttr = page.getAttribute("data-path") || location.pathname;
      const template = sessionStorage.getItem(PATH_TEMPLATE_KEY);
      if (template) {
        const matched = (() => {
          const tParts = template.split("/");
          const pParts = pathAttr.split("/");
          if (tParts.length !== pParts.length) return null;
          const out = {};
          for (let i = 0; i < tParts.length; i += 1) {
            const t = tParts[i];
            const p = pParts[i];
            if (t.startsWith(":") && t.length > 1) {
              try { out[t.slice(1)] = decodeURIComponent(p); } catch { out[t.slice(1)] = p; }
              continue;
            }
            if (t !== p) return null;
          }
          return out;
        })();
        if (matched) {
          savePairs(PATH_KEY, Object.entries(matched).map(([key, value]) => ({ key, value })));
        }
      }
    }

    function emptyAuth() {
      return { type: "none", token: "", username: "", password: "", key: "", value: "", in: "header", mode: "inherit" };
    }

    function authStorageKey(scope) {
      return scope === "global" ? AUTH_GLOBAL_KEY : AUTH_KEY;
    }

    function loadAuth(key) {
      try {
        const raw = sessionStorage.getItem(key);
        if (!raw) return emptyAuth();
        const parsed = JSON.parse(raw);
        const type = parsed && parsed.type;
        if (type !== "bearer" && type !== "basic" && type !== "apikey" && type !== "none") return emptyAuth();
        return {
          type,
          token: typeof parsed.token === "string" ? parsed.token : "",
          username: typeof parsed.username === "string" ? parsed.username : "",
          password: typeof parsed.password === "string" ? parsed.password : "",
          key: typeof parsed.key === "string" ? parsed.key : "",
          value: typeof parsed.value === "string" ? parsed.value : "",
          in: parsed.in === "query" ? "query" : "header",
          mode: parsed.mode === "custom" ? "custom" : "inherit",
        };
      } catch {
        return emptyAuth();
      }
    }

    function readAuth(scope) {
      const root = document.querySelector('[data-auth-scope="' + scope + '"]');
      if (!root) return loadAuth(authStorageKey(scope));
      const on = root.querySelector("[data-auth-type].is-on");
      const type = on ? on.getAttribute("data-auth-type") : "none";
      const field = (name) => {
        const input = root.querySelector('[data-auth-field="' + name + '"]');
        return input ? input.value : "";
      };
      const inBtn = root.querySelector("[data-auth-in].is-on");
      const modeBtn = root.querySelector("[data-auth-mode].is-on");
      const mode = modeBtn && modeBtn.getAttribute("data-auth-mode") === "custom" ? "custom" : "inherit";
      return {
        type: type === "bearer" || type === "basic" || type === "apikey" ? type : "none",
        token: field("token"),
        username: field("username"),
        password: field("password"),
        key: field("key"),
        value: field("value"),
        in: inBtn && inBtn.getAttribute("data-auth-in") === "query" ? "query" : "header",
        mode,
      };
    }

    function authLabel(auth) {
      if (auth.type === "bearer") return "Bearer";
      if (auth.type === "basic") return "Basic";
      if (auth.type === "apikey") return "API";
      return "No";
    }

    function paintAuth(scope, auth) {
      const root = document.querySelector('[data-auth-scope="' + scope + '"]');
      if (root) {
        for (const btn of root.querySelectorAll("[data-auth-type]")) {
          const on = btn.getAttribute("data-auth-type") === auth.type;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        for (const pane of root.querySelectorAll("[data-auth-pane]")) {
          pane.hidden = pane.getAttribute("data-auth-pane") !== auth.type;
        }
        for (const btn of root.querySelectorAll("[data-auth-in]")) {
          const on = (btn.getAttribute("data-auth-in") || "header") === auth.in;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        const mode = auth.mode === "custom" ? "custom" : "inherit";
        for (const btn of root.querySelectorAll("[data-auth-mode]")) {
          const on = btn.getAttribute("data-auth-mode") === mode;
          btn.classList.toggle("is-on", on);
          btn.setAttribute("aria-pressed", on ? "true" : "false");
        }
        const custom = root.querySelector("[data-auth-custom]");
        if (custom) custom.hidden = mode !== "custom";
      }
      if (scope === "global") {
        const btn = document.querySelector("[data-slot=json-code-global-auth]");
        if (btn) {
          const active = auth.type !== "none";
          btn.classList.toggle("is-on", active);
          btn.title = active ? "Global authentication · " + authLabel(auth) : "Global authentication";
        }
      }
    }

    function fillAuth(scope) {
      const auth = loadAuth(authStorageKey(scope));
      const root = document.querySelector('[data-auth-scope="' + scope + '"]');
      if (root) {
        const set = (name, value) => {
          const input = root.querySelector('[data-auth-field="' + name + '"]');
          if (input) input.value = value;
        };
        set("token", auth.token);
        set("username", auth.username);
        set("password", auth.password);
        set("key", auth.key);
        set("value", auth.value);
      }
      paintAuth(scope, auth);
    }

    function storedAuth(auth) {
      return auth;
    }

    function forgetSecretsOnReload() {
      try {
        const nav = performance.getEntriesByType("navigation")[0];
        if (!nav || nav.type !== "reload") return;
        const mark = String(nav.startTime);
        if (sessionStorage.getItem("oke:json-code:reload-seen") === mark) return;
        sessionStorage.setItem("oke:json-code:reload-seen", mark);
        for (const key of [AUTH_KEY, AUTH_GLOBAL_KEY]) {
          const auth = loadAuth(key);
          sessionStorage.setItem(key, JSON.stringify({ ...auth, token: "", password: "", value: "" }));
        }
      } catch {}
    }

    function persistAuth(scope) {
      const auth = readAuth(scope);
      sessionStorage.setItem(authStorageKey(scope), JSON.stringify(storedAuth(auth)));
      paintAuth(scope, auth);
    }

    function effectiveAuth() {
      const request = readAuth("request");
      if (request.mode === "custom") return request;
      return readAuth("global");
    }

    function basicAuthorization(user, pass) {
      const bytes = new TextEncoder().encode(String(user) + ":" + String(pass));
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return "Basic " + btoa(bin);
    }

    function headersMode() {
      return sessionStorage.getItem(HEADERS_MODE_KEY) === "custom" ? "custom" : "inherit";
    }

    function paintHeadersMode(mode) {
      const next = mode === "custom" ? "custom" : "inherit";
      const root = document.querySelector('[data-rail-section="headers"]');
      if (!root) return;
      for (const btn of root.querySelectorAll("[data-headers-mode]")) {
        const on = btn.getAttribute("data-headers-mode") === next;
        btn.classList.toggle("is-on", on);
        btn.setAttribute("aria-pressed", on ? "true" : "false");
      }
      const custom = root.querySelector("[data-headers-custom]");
      if (custom) custom.hidden = next !== "custom";
    }

    function applyHeaderPairs(headers, pairs) {
      for (const p of pairs) {
        const k = (p.key || "").trim();
        if (!k || k.toLowerCase() === "authorization") continue;
        headers[k] = p.value ?? "";
      }
    }

    function requestHeaders(contentType) {
      const headers = { accept: ACCEPT };
      applyHeaderPairs(headers, loadPairs(HEADERS_GLOBAL_KEY));
      if (headersMode() === "custom") applyHeaderPairs(headers, loadPairs(HEADERS_KEY));
      const auth = effectiveAuth();
      if (auth.type === "bearer" && auth.token.trim()) {
        headers.authorization = "Bearer " + auth.token.trim();
      } else if (auth.type === "basic" && (auth.username || auth.password)) {
        headers.authorization = basicAuthorization(auth.username, auth.password);
      } else if (auth.type === "apikey" && auth.in !== "query" && auth.key.trim()) {
        headers[auth.key.trim()] = auth.value ?? "";
      }
      if (contentType) {
        const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
        if (!hasCt) headers["content-type"] = contentType;
      }
      return headers;
    }

    function buildQueryUrl(pathname) {
      const params = new URLSearchParams();
      for (const p of loadPairs(QUERY_KEY)) {
        const k = (p.key || "").trim();
        if (!k) continue;
        params.set(k, p.value ?? "");
      }
      const auth = effectiveAuth();
      if (auth.type === "apikey" && auth.in === "query" && auth.key.trim()) {
        params.set(auth.key.trim(), auth.value ?? "");
      }
      const q = params.toString();
      return q ? pathname + "?" + q : pathname;
    }

    function buildRequestBody() {
      const mode = bodyMode();
      if (mode === "json") {
        const raw = (bodyRaw?.value ?? sessionStorage.getItem(BODY_JSON_KEY) ?? "").trim();
        if (!raw) return { ok: true, empty: true };
        try {
          JSON.parse(raw);
        } catch {
          return { ok: false, error: "Body must be valid JSON." };
        }
        return { ok: true, empty: false, body: raw, contentType: "application/json" };
      }
      const pairs = collectKv("body");
      if (pairs.length === 0) return { ok: true, empty: true };
      const params = new URLSearchParams();
      for (const p of pairs) params.set(p.key, p.value ?? "");
      return {
        ok: true,
        empty: false,
        body: params.toString(),
        contentType: "application/x-www-form-urlencoded",
      };
    }
`;
}
