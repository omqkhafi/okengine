/**
 * Path templates: `:param` names, matching and filling.
 *
 * @module
 */

/**
 * Collect `:param` names from an HTTP path template.
 *
 * @param path - e.g. `/notes/:id/archive`
 */
export function pathParamNames(path: string): string[] {
  const names: string[] = [];
  for (const seg of path.split("/")) {
    if (seg.startsWith(":") && seg.length > 1) names.push(seg.slice(1));
  }
  return names;
}

/**
 * Match a pathname against a `:param` template.
 *
 * @param template - e.g. `/notes/:id`
 * @param pathname - e.g. `/notes/abc`
 */
export function matchPathTemplate(
  template: string,
  pathname: string,
): Record<string, string> | null {
  const tParts = template.split("/");
  const pParts = pathname.split("/");
  if (tParts.length !== pParts.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < tParts.length; i += 1) {
    const t = tParts[i]!;
    const p = pParts[i]!;
    if (t.startsWith(":") && t.length > 1) {
      try {
        out[t.slice(1)] = decodeURIComponent(p);
      } catch {
        out[t.slice(1)] = p;
      }
      continue;
    }
    if (t !== p) return null;
  }
  return out;
}

/**
 * Fill a path template with values. Returns null when any param is empty.
 *
 * @param template - e.g. `/notes/:id`
 * @param values - param name → value
 */
export function fillPathTemplate(
  template: string,
  values: Readonly<Record<string, string>>,
): string | null {
  const parts = template.split("/");
  const out: string[] = [];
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
