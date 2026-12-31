/**
 * A double click on a write button must write once: `pending` disables the button only after a
 * re-render, which the second click of a double click beats.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SqlWriteNotice } from "./sql-write-notice.tsx";
import { storeLocale } from "../lib/store-text.ts";
import { firstClick } from "@/lib/first-click.ts";

const GLOBALS = [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "ShadowRoot",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "Event",
  "MouseEvent",
] as const;

let previous: Record<string, unknown> = {};
let root: Root;
let win: Window;

beforeEach(() => {
  win = new Window();
  const target = globalThis as unknown as Record<string, unknown>;
  const source = win as unknown as Record<string, unknown>;
  previous = {};
  for (const key of GLOBALS) {
    previous[key] = target[key];
    const value = source[key];
    target[key] =
      typeof value === "function" && /^[a-z]/.test(key) ? value.bind(win) : (value ?? win);
  }
  target["IS_REACT_ACT_ENVIRONMENT"] = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  await win.happyDOM.close();
  const target = globalThis as unknown as Record<string, unknown>;
  for (const key of GLOBALS) target[key] = previous[key];
  delete target["IS_REACT_ACT_ENVIRONMENT"];
});

const render = async (node: JSX.Element): Promise<void> => {
  await act(async () => root.render(node));
};

/** The two click events a browser sends for one double click. */
const doubleClick = async (selector: string): Promise<void> => {
  const button = document.querySelector(selector)!;
  for (const detail of [1, 2]) {
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
    });
  }
};

describe("a double click writes once", () => {
  // The sheets need a browser (their portal), so the footer button's handler is tested alone.
  test("in every sheet footer", () => {
    let calls = 0;
    const click = firstClick(() => calls++);
    // Keyboard activation reports no click count.
    let prevented = 0;
    for (const detail of [1, 2, 3]) click({ detail, preventDefault: () => prevented++ });
    expect(prevented).toBe(2);
    expect(calls).toBe(1);
    click({ detail: 0 });
    expect(calls).toBe(2);
  });

  test("on the SQL box's Apply", async () => {
    let calls = 0;
    await render(
      <SqlWriteNotice
        state={{ phase: "preview", affected: 3 }}
        locale={storeLocale("en")}
        pending={false}
        onApply={() => calls++}
        onDiscard={() => undefined}
      />,
    );
    await doubleClick('[data-slot="store-query-apply"]');
    expect(calls).toBe(1);
  });
});
