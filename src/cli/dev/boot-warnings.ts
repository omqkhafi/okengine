/**
 * Capture kernel `oke boot:` warnings so the live board can place them.
 *
 * @module
 */

import { formatBootWarn } from "../../term.ts";

/**
 * Wrap `console.warn` for the session.
 *
 * @param write - Current chrome writer (read at call time)
 */
export function captureBootWarnings(write: (text: string) => void) {
  const previousWarn = console.warn;
  const bootNotices: string[] = [];
  const noticeSeen = new Set<string>();
  let chromeReady = false;
  console.warn = (...args: unknown[]) => {
    const msg = args.map(String).join(" ");
    if (/^oke boot:/i.test(msg.trim())) {
      const key = msg.trim().replace(/\s+/g, " ");
      if (noticeSeen.has(key)) return;
      noticeSeen.add(key);
      if (chromeReady) write(formatBootWarn(msg.trim()));
      else bootNotices.push(msg.trim());
      return;
    }
    previousWarn.apply(console, args as Parameters<typeof console.warn>);
  };
  const restoreWarn = () => {
    console.warn = previousWarn;
  };
  return {
    bootNotices,
    restoreWarn,
    markChromeReady: () => {
      chromeReady = true;
    },
  };
}
