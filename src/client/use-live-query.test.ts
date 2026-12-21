/**
 * Live query store over fake SSE: frames replace rows, optimistic patches,
 * resume, and the auth close.
 */

import { describe, expect, test } from "bun:test";
import { createClient } from "./create.ts";
import { createLiveQuery } from "./use-live-query.ts";

type Task = { id: string; title: string };

const task = (id: string, title = id): Task => ({ id, title });

/** A fake live-read route: one controllable connection per request. */
function route(opts: { refresh?: () => Promise<string | null> } = {}) {
  const requests: Headers[] = [];
  const statuses: number[] = [];
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined;
  const enc = new TextEncoder();
  const api = createClient("http://app.test", {
    ...(opts.refresh ? { auth: { getToken: () => "t", refresh: opts.refresh } } : {}),
    fetch: async (_url, init) => {
      requests.push(new Headers(init?.headers));
      const status = statuses.shift() ?? 200;
      if (status !== 200) return new Response("", { status });
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            writer = controller;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const send = (text: string): void => writer!.enqueue(enc.encode(text));
  return {
    api,
    requests,
    statuses,
    frame: (id: string, rows: Task[]) => send(`id: ${id}\ndata: ${JSON.stringify({ rows })}\n\n`),
    drop: () => writer!.close(),
    authClose: () => {
      send(": oke:auth\n\ndata: [DONE]\n\n");
      writer!.close();
    },
  };
}

async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timeout");
    await Bun.sleep(5);
  }
}

/** A mutation answered when the test says so. */
function deferred() {
  let resolve!: (result: { error: unknown }) => void;
  const promise = new Promise<{ error: unknown }>((r) => {
    resolve = r;
  });
  return {
    send: () => promise,
    ok: () => resolve({ error: null }),
    fail: () => resolve({ error: {} }),
  };
}

const rename = (title: string) => (rows: readonly Task[]) =>
  rows.map((row) => (row.id === "1" ? { ...row, title } : row));

async function opened(r: ReturnType<typeof route>) {
  const live = createLiveQuery<Task>(r.api, "/tasks/live");
  live.start();
  await until(() => live.getState().isConnected);
  const titles = () => live.getState().data?.map((row) => row.title);
  return { live, titles };
}

describe("createLiveQuery", () => {
  test("each frame replaces the rows", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    expect(live.getState()).toMatchObject({ data: null, isLoading: true });
    r.frame("a", [task("1"), task("2")]);
    await until(() => titles()?.length === 2);
    r.frame("b", [task("3")]);
    await until(() => titles()?.length === 1);
    expect(titles()).toEqual(["3"]);
    expect(live.getState().isLoading).toBe(false);
    live.stop();
  });

  test("an optimistic patch holds until the first frame after the response", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    r.frame("a", [task("1", "old")]);
    await until(() => titles() !== undefined);
    const call = deferred();
    const done = live.mutate(call.send, rename("new"));
    expect(titles()).toEqual(["new"]);
    call.ok();
    await done;
    expect(titles()).toEqual(["new"]);
    r.frame("b", [task("1", "server")]);
    await until(() => titles()?.[0] === "server");
    expect(r.requests).toHaveLength(1);
    live.stop();
  });

  test("a failed mutation rolls the patch back", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    r.frame("a", [task("1", "old")]);
    await until(() => titles() !== undefined);
    const call = deferred();
    const done = live.mutate(call.send, rename("new"));
    call.fail();
    await done;
    expect(titles()).toEqual(["old"]);
    await expect(
      live.mutate(async () => {
        throw new Error("offline");
      }, rename("new")),
    ).rejects.toThrow("offline");
    expect(titles()).toEqual(["old"]);
    live.stop();
  });

  test("a frame that overtakes the response reopens without a cursor", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    r.frame("a", [task("1", "old")]);
    await until(() => titles() !== undefined);
    const call = deferred();
    const done = live.mutate(call.send, (rows) => [...rows, task("temp", "new")]);
    r.frame("b", [task("1", "old"), task("2", "new")]);
    await until(() => titles()?.length === 3);
    call.ok();
    await done;
    await until(() => r.requests.length === 2 && live.getState().isConnected);
    expect(r.requests[1]!.get("last-event-id")).toBeNull();
    r.frame("b", [task("1", "old"), task("2", "new")]);
    await until(() => titles()?.length === 2);
    live.stop();
  });

  test("a dropped stream reopens with Last-Event-ID", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    r.frame("snapshot-7", [task("1")]);
    await until(() => titles() !== undefined);
    r.drop();
    await until(() => live.getState().isReconnecting);
    expect(titles()).toEqual(["1"]);
    await until(() => r.requests.length === 2 && live.getState().isConnected);
    expect(r.requests[1]!.get("last-event-id")).toBe("snapshot-7");
    expect(live.getState()).toMatchObject({ isReconnecting: false, error: null });
    live.stop();
  });

  test("an auth close does not reconnect", async () => {
    const r = route();
    const { live, titles } = await opened(r);
    r.frame("a", [task("1")]);
    await until(() => titles() !== undefined);
    r.authClose();
    await until(() => live.getState().error?.kind === "auth");
    await Bun.sleep(700);
    expect(r.requests).toHaveLength(1);
    expect(live.getState()).toMatchObject({ isConnected: false, isReconnecting: false });
    live.stop();
  });

  test("an auth close refreshes once, and a refused reopen is final", async () => {
    let refreshes = 0;
    const r = route({
      refresh: async () => {
        refreshes += 1;
        return "next";
      },
    });
    const { live, titles } = await opened(r);
    r.frame("a", [task("1")]);
    await until(() => titles() !== undefined);
    r.statuses.push(401, 401);
    r.authClose();
    await until(() => live.getState().error?.kind === "auth");
    await Bun.sleep(700);
    // The reopen and its one retry after the usual 401 refresh.
    expect(r.requests).toHaveLength(3);
    expect(refreshes).toBe(2);
    expect(r.requests[1]!.get("last-event-id")).toBe("a");
    live.stop();
  });

  test("a second auth close right after a refresh is final", async () => {
    const r = route({ refresh: async () => "next" });
    const { live } = await opened(r);
    r.authClose();
    await until(() => r.requests.length === 2 && live.getState().isConnected);
    r.authClose();
    await until(() => live.getState().error?.kind === "auth");
    await Bun.sleep(700);
    expect(r.requests).toHaveLength(2);
    live.stop();
  });
});
