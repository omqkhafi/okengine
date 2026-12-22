/**
 * Inline script of the JSON page, part 2: request body editor and highlighter.
 *
 * @module
 */

/** Source text of this part of the page script. */
export function jsonCodeBodyScript(): string {
  return `    function isJsonIdentChar(ch) {
      return Boolean(ch) && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_");
    }

    function scanBodyString(source, start) {
      let i = start + 1;
      while (i < source.length) {
        const ch = source[i];
        if (ch === "\\\\") { i += 2; continue; }
        if (ch === '"') return i + 1;
        i += 1;
      }
      return source.length;
    }

    function scanBodyNumber(source, start) {
      let i = start;
      if (source[i] === "-") i += 1;
      while (i < source.length && source[i] >= "0" && source[i] <= "9") i += 1;
      if (source[i] === ".") {
        i += 1;
        while (i < source.length && source[i] >= "0" && source[i] <= "9") i += 1;
      }
      const exp = source[i];
      if (exp === "e" || exp === "E") {
        i += 1;
        if (source[i] === "+" || source[i] === "-") i += 1;
        while (i < source.length && source[i] >= "0" && source[i] <= "9") i += 1;
      }
      return i;
    }

    function tokenizeBodyJson(source) {
      const tokens = [];
      let i = 0;
      while (i < source.length) {
        const ch = source[i];
        if (ch === " " || ch === "\\t" || ch === "\\n" || ch === "\\r") {
          let end = i + 1;
          while (end < source.length) {
            const next = source[end];
            if (next !== " " && next !== "\\t" && next !== "\\n" && next !== "\\r") break;
            end += 1;
          }
          tokens.push({ kind: "space", text: source.slice(i, end) });
          i = end;
          continue;
        }
        if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
          tokens.push({ kind: "punct", text: ch });
          i += 1;
          continue;
        }
        if (ch === '"') {
          const end = scanBodyString(source, i);
          tokens.push({ kind: "string", text: source.slice(i, end) });
          i = end;
          continue;
        }
        if (ch === "-" || (ch >= "0" && ch <= "9")) {
          const end = scanBodyNumber(source, i);
          tokens.push({ kind: "number", text: source.slice(i, end) });
          i = end;
          continue;
        }
        if (source.startsWith("true", i) && !isJsonIdentChar(source[i + 4])) {
          tokens.push({ kind: "literal", text: "true" });
          i += 4;
          continue;
        }
        if (source.startsWith("false", i) && !isJsonIdentChar(source[i + 5])) {
          tokens.push({ kind: "literal", text: "false" });
          i += 5;
          continue;
        }
        if (source.startsWith("null", i) && !isJsonIdentChar(source[i + 4])) {
          tokens.push({ kind: "literal", text: "null" });
          i += 4;
          continue;
        }
        tokens.push({ kind: "space", text: ch });
        i += 1;
      }
      const out = [];
      for (let t = 0; t < tokens.length; t += 1) {
        const token = tokens[t];
        if (token.kind !== "string") {
          out.push(token);
          continue;
        }
        let j = t + 1;
        while (j < tokens.length && tokens[j].kind === "space") j += 1;
        out.push(
          tokens[j] && tokens[j].kind === "punct" && tokens[j].text === ":"
            ? { kind: "key", text: token.text }
            : token,
        );
      }
      return out;
    }

    function highlightBodyJson(source) {
      if (!source) return "";
      return tokenizeBodyJson(source).map((token) => {
        const text = String(token.text)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");
        if (token.kind === "key") return '<span class="k">' + text + "</span>";
        if (token.kind === "string") return '<span class="s">' + text + "</span>";
        if (token.kind === "number") return '<span class="m">' + text + "</span>";
        if (token.kind === "literal") return '<span class="l">' + text + "</span>";
        if (token.kind === "punct") return '<span class="p">' + text + "</span>";
        return text;
      }).join("");
    }

    function refreshBodyHighlight(opts) {
      if (!bodyRaw || !bodyHi) return;
      const soft = !opts || opts.soft !== false;
      const text = bodyRaw.value;
      bodyHi.innerHTML = highlightBodyJson(text);
      bodyRaw.style.height = "auto";
      bodyRaw.style.height = Math.max(bodyRaw.scrollHeight, 128) + "px";
      const trim = text.trim();
      if (!trim) {
        setBodyError("");
        return;
      }
      try {
        JSON.parse(trim);
        setBodyError("");
      } catch {
        if (soft) {
          if (bodyEditor) bodyEditor.classList.add("is-bad");
          bodyRaw.classList.add("is-bad");
          if (bodyError) {
            bodyError.hidden = true;
            bodyError.textContent = "";
          }
        } else {
          setBodyError("Body must be valid JSON.");
        }
      }
    }

    function prettyBodyJson() {
      if (!bodyRaw) return;
      const trim = bodyRaw.value.trim();
      if (!trim) return;
      try {
        bodyRaw.value = JSON.stringify(JSON.parse(trim), null, 2);
        sessionStorage.setItem(BODY_JSON_KEY, bodyRaw.value);
        refreshBodyHighlight({ soft: true });
      } catch {
        refreshBodyHighlight({ soft: false });
      }
    }

    function syncBodyMode(mode) {
      const next = mode === "json" ? "json" : "form";
      sessionStorage.setItem(BODY_MODE_KEY, next);
      for (const el of bodyModeBtns) {
        const on = el.getAttribute("data-mode") === next;
        el.classList.toggle("is-on", on);
        el.setAttribute("aria-pressed", on ? "true" : "false");
      }
      if (bodyFormHost) bodyFormHost.hidden = next !== "form";
      if (bodyJsonHost) bodyJsonHost.hidden = next !== "json";
      if (next === "form") {
        setBodyError("");
        renderKv("body");
      } else if (bodyRaw) {
        bodyRaw.value = sessionStorage.getItem(BODY_JSON_KEY) || "";
        refreshBodyHighlight({ soft: true });
      }
    }

    function syncPathChapter() {
      const pathSection = document.querySelector('[data-rail-section="path"]');
      if (!(pathSection instanceof HTMLElement)) return;
      const template = sessionStorage.getItem(PATH_TEMPLATE_KEY) || "";
      const show = pathNames(template).length > 0;
      pathSection.hidden = !show;
      if (!show && pathSection instanceof HTMLDetailsElement) pathSection.open = false;
    }

    function openSection(name) {
      if (!SECTIONS.includes(name)) return;
      sessionStorage.setItem(SECTION_KEY, name);
      if (railCheck) railCheck.checked = true;
      const section = document.querySelector('[data-rail-section="' + name + '"]');
      if (section instanceof HTMLDetailsElement) {
        section.hidden = false;
        section.open = true;
        section.scrollIntoView({ block: "nearest" });
      }
      if (name === "auth") fillAuth("request");
      else if (name === "cookies" || name === "headers" || name === "query" || name === "path" || name === "body") {
        if (name === "body") syncBodyMode(bodyMode());
        else renderKv(name);
      }
    }
`;
}
