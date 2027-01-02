/**
 * HEAD answers wherever GET does (RFC 9110 §9.3.2).
 */

import { describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { createBunRuntime } from "../runtime/bun.ts";
import { oke } from "./app.ts";
import { flow } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

/** Streams whose source was told to stop. */
const cancelled: string[] = [];

/** The status line and headers a HEAD request gets on the socket. */
function headOnWire(port: number, path: string): Promise<string> {
  return new Promise((done, fail) => {
    let text = "";
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`HEAD ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => (text += chunk.toString()));
    socket.on("end", () => done(text.toLowerCase()));
    socket.on("error", fail);
  });
}

function build(preset: "default" | "edge") {
  resetBindings();
  on(
    http.get("/links/:code").public(),
    flow("head.get", {
      effects: {},
      do: (input) => new Response(`code=${(input as { code: string }).code}`, { status: 201 }),
    }),
  );
  on(http.get("/json").public(), flow("head.json", { effects: {}, do: () => ({ ok: true }) }));
  on(http.get("/both").public(), flow("head.bothGet", { effects: {}, do: () => "get" }));
  on(
    http.head("/both").public(),
    flow("head.bothHead", {
      effects: {},
      do: () => new Response(null, { headers: { "x-explicit": "1" } }),
    }),
  );
  on(http.post("/write").public(), flow("head.write", { effects: {}, do: () => null }));
  on(
    http.get("/events").public(),
    flow("head.events", {
      effects: {},
      do: (_input, fx) =>
        fx.json.stream(
          (async function* () {
            await new Promise(() => {});
            yield 1;
          })(),
        ),
    }),
  );
  on(
    http.get("/feed").public(),
    flow("head.feed", {
      effects: {},
      do: () => {
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await Bun.sleep(1);
            controller.enqueue(new TextEncoder().encode("{}\n"));
          },
          cancel: () => void cancelled.push("/feed"),
        });
        return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
      },
    }),
  );
  on(
    http.get("/download").public(),
    flow("head.download", {
      effects: {},
      do: () => {
        const body = new ReadableStream<Uint8Array>(
          {
            pull: () => void expect.unreachable("HEAD read the body"),
            cancel: () => void cancelled.push("/download"),
          },
          { highWaterMark: 0 },
        );
        return new Response(body, { headers: { "content-length": "5000000000" } });
      },
    }),
  );
  return oke({ autoBoot: false, name: `head-${preset}`, router: preset });
}

describe.each(["default", "edge"] as const)("HEAD (%s router)", (preset) => {
  const head = (path: string) =>
    build(preset).fetch(new Request(`http://localhost${path}`, { method: "HEAD" }));

  test("has the status and headers of GET, and no body", async () => {
    for (const path of ["/links/abc", "/json", "/_/ready", "/missing"]) {
      const app = build(preset);
      const get = await app.fetch(new Request(`http://localhost${path}`));
      const res = await app.fetch(new Request(`http://localhost${path}`, { method: "HEAD" }));
      const text = await get.text();
      expect(res.status).toBe(get.status);
      expect(res.body).toBeNull();
      // The body is not read, so no length is counted from it.
      expect([...res.headers]).toEqual([...get.headers]);
      if (path === "/json") expect(text.length).toBeGreaterThan(0);
    }
  });

  test("an explicit http.head() wins", async () => {
    expect((await head("/both")).headers.get("x-explicit")).toBe("1");
  });

  test("405 where GET is 405, and Allow lists HEAD beside GET", async () => {
    const write = await head("/write");
    expect(write.status).toBe(405);
    expect(write.headers.get("allow")).toBe("POST");
    const json = await build(preset).fetch(
      new Request("http://localhost/json", { method: "DELETE" }),
    );
    expect(json.headers.get("allow")).toBe("GET, HEAD");
  });

  test("does not wait for a stream that never ends", async () => {
    const res = await head("/events");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/event-stream");
    expect(res.body).toBeNull();
  });

  test("cancels a body instead of reading it, and keeps a length GET set", async () => {
    cancelled.length = 0;
    expect((await head("/feed")).headers.has("content-length")).toBe(false);
    expect((await head("/download")).headers.get("content-length")).toBe("5000000000");
    expect(cancelled).toEqual(["/feed", "/download"]);
  });

  test("over Bun.serve: no body, and never a Content-Length of 0", async () => {
    const handle = createBunRuntime().serve(build(preset), { port: 0 });
    try {
      for (const path of ["/json", "/links/abc", "/feed", "/events", "/download"]) {
        const wire = await headOnWire(handle.port, path);
        expect(wire).toStartWith("http/1.1 20");
        expect(wire).toEndWith("\r\n\r\n");
        expect(wire.indexOf("\r\n\r\n")).toBe(wire.length - 4);
        expect(wire).not.toContain("content-length: 0\r\n");
        if (path === "/download") expect(wire).toContain("content-length: 5000000000\r\n");
      }
    } finally {
      await handle.stop(true);
    }
  });
});
