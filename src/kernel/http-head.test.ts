/**
 * HEAD answers wherever GET does (RFC 9110 §9.3.2).
 */

import { describe, expect, test } from "bun:test";
import { createBunRuntime } from "../runtime/bun.ts";
import { oke } from "./app.ts";
import { flow } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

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
      const expected = new Headers(get.headers);
      if (text.length > 0) expected.set("content-length", String(Buffer.byteLength(text)));
      expect([...res.headers]).toEqual([...expected]);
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

  test("over Bun.serve", async () => {
    const handle = createBunRuntime().serve(build(preset), { port: 0 });
    try {
      const res = await fetch(new URL("/json", handle.url), { method: "HEAD" });
      expect(res.status).toBe(200);
      expect(Number(res.headers.get("content-length"))).toBeGreaterThan(0);
    } finally {
      await handle.stop(true);
    }
  });
});
