/**
 * `useLiveQuery` in React, end to end: a `createTestApp` app serving
 * `fx.live(tasks, { query })`, read and written through the client.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";

import { createClient } from "../client/create.ts";
import type { ClientCall } from "../client/types.ts";
import { store } from "../elements/store/declare.ts";
import { oke } from "../kernel/app.ts";
import { flow, type AnyFlowDef } from "../kernel/flow.ts";
import { http } from "../kernel/triggers.ts";
import { createTestApp } from "../test/create-test-app.ts";
import { useLiveQuery, type UseLiveQueryState } from "./use-live-query.ts";

type Task = { id: number; title: string };

const notes = table(
  "live_hook_notes",
  { id: t.identity(), title: t.text() },
  { tenancy: global("shared"), watch: watch() },
);
const appSchema = schema({
  tables: [notes],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});

describe("useLiveQuery", () => {
  let happy: Window;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    happy = new Window({ url: "http://app.test/" });
    Object.defineProperty(globalThis, "window", {
      value: happy,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: happy.document,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    happy.close();
  });

  test("shows the initial frame, an optimistic row, and the frame after the write", async () => {
    const db = store.sql("db", { schema: appSchema });
    const list = flow("notes.live", {
      effects: { reads: ["sql:live_hook_notes"] },
      do: (_input: unknown, fx) =>
        fx.live(fx.store(db).live_hook_notes, { query: { orderBy: { id: "asc" }, limit: 10 } }),
    });
    const add = flow("notes.add", {
      effects: { writes: ["sql:live_hook_notes"] },
      do: async ({ title }: { title: string }, fx) => {
        await fx.store(db).live_hook_notes.insert({ title });
        return true;
      },
    });
    const app = oke({
      name: "live-hook",
      env: "test",
      stores: [db],
      bindings: [
        { trigger: http.get("/notes/live").gate("public"), flow: list as AnyFlowDef },
        {
          trigger: http.post("/notes", { in: z.object({ title: z.string() }) }).public(),
          flow: add as unknown as AnyFlowDef,
        },
      ],
      registry: "ignore",
    });
    const harness = await createTestApp(app, { capability: "open" });
    const api = createClient("http://app.test", {
      routes: { "notes.add": { method: "POST", path: "/notes" } },
      fetch: (url, init) => harness.app.fetch(new Request(url as string, init as RequestInit)),
    }) as unknown as {
      notes: { add: ClientCall<{ title: string }, boolean, Record<string, never>> };
    };

    let state: UseLiveQueryState<Task> | undefined;
    function Probe(): null {
      state = useLiveQuery<Task>({ api, path: "/notes/live" });
      return null;
    }
    const host = happy.document.createElement("div");
    const root = createRoot(host as unknown as Element);
    const titles = () => state?.data?.map((row) => row.title);
    const until = async (pred: () => boolean): Promise<void> => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > 10_000) throw new Error(`timeout: ${JSON.stringify(state)}`);
        await Bun.sleep(10);
      }
    };
    try {
      root.render(createElement(Probe));
      await until(() => titles() !== undefined);
      expect(titles()).toEqual([]);

      const added = state!.mutate(
        api.notes.add,
        { title: "first" },
        { optimistic: (rows) => [...rows, { id: -1, title: "first" }] },
      );
      await until(() => titles()?.length === 1);
      expect((await added).error).toBeNull();
      await until(() => (state?.data?.[0]?.id ?? -1) > 0 && titles()?.length === 1);
      expect(titles()).toEqual(["first"]);
    } finally {
      root.unmount();
      await harness.close();
    }
  }, 60_000);
});
