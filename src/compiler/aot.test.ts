import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { oke } from "../kernel/app.ts";
import { flow, resetFlowSeq } from "../kernel/flow.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import { VALIDATION_ERROR_CODE } from "../validation/standard-schema.ts";
import { compileAot, sucrose } from "./aot.ts";
import { compileDynamic } from "./dynamic.ts";

beforeEach(() => {
  resetBindings();
  resetFlowSeq();
});

describe("sucrose — context inference", () => {
  test("POST enables body; path params enable params; skips unused slots", () => {
    const inference = sucrose({
      handler: ((input: { flightId: string }) => input) as never,
      path: "/bookings",
      method: "POST",
      hasSchema: true,
    });
    expect(inference.body).toBe(true);
    expect(inference.params).toBe(false);
    expect(inference.query).toBe(false);
    expect(inference.headers).toBe(false);
    expect(inference.cookie).toBe(false);
  });

  test("detects context.body / query / headers access", () => {
    const inference = sucrose({
      handler: ((ctx: { body: unknown; query: unknown; headers: unknown }) => ({
        body: ctx.body,
        q: ctx.query,
        h: ctx.headers,
      })) as never,
      method: "GET",
      path: "/",
    });
    expect(inference.body).toBe(true);
    expect(inference.query).toBe(true);
    expect(inference.headers).toBe(true);
  });

  test("GET /:id enables params only", () => {
    const inference = sucrose({
      handler: (({ id }: { id: string }) => ({ id })) as never,
      path: "/notes/:id",
      method: "GET",
      hasSchema: true,
    });
    expect(inference.params).toBe(true);
    expect(inference.body).toBe(false);
  });

  test("QUERY enables body like POST", () => {
    const inference = sucrose({
      handler: ((input: { n: number }) => input) as never,
      path: "/q",
      method: "QUERY",
      hasSchema: true,
    });
    expect(inference.body).toBe(true);
    expect(inference.params).toBe(false);
  });
});

describe("compileAot", () => {
  test("generates aot handler that validates JSON POST", async () => {
    const schema = z.object({
      flightId: z.string().min(1),
      seats: z.number().int().min(1),
    });
    const compiled = compileAot({
      method: "POST",
      path: "/bookings",
      handler: ((input: { flightId: string; seats: number }) => input) as never,
      schema,
    });
    expect(compiled.aot).toBe(true);
    expect(compiled.inference.body).toBe(true);

    const ok = await compiled.parseValidate(
      new Request("http://localhost/bookings", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 2 }),
        headers: { "content-type": "application/json" },
      }),
      {},
    );
    expect(ok).toEqual({
      ok: true,
      input: { flightId: "SK1", seats: 2 },
    });

    const bad = await compiled.parseValidate(
      new Request("http://localhost/bookings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ flightId: "SK1", seats: 0 }),
      }),
      {},
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.failure.error.code).toBe(VALIDATION_ERROR_CODE);
    }
  });

  test("dynamic path never uses new Function", () => {
    const compiled = compileDynamic({
      method: "POST",
      path: "/x",
      handler: (() => null) as never,
      schema: z.object({ n: z.number() }),
    });
    expect(compiled.aot).toBe(false);
    expect(compiled.inference.body).toBe(true);
    expect(compiled.inference.headers).toBe(true);
  });
});

describe("typed error narrowing end-to-end", () => {
  test("declared FlightFull narrows by error.code; validation is not a throw", async () => {
    const Booking = z.object({
      flightId: z.string().min(1),
      seats: z.number().int().min(1),
    });
    const FlightFull = z.object({ seatsLeft: z.number() });

    on(
      http
        .post("/bookings", {
          in: Booking,
          out: z.object({ id: z.string() }),
          errors: { FlightFull },
        })
        .public(),
      flow("bookings.create", {
        do: (input: { flightId: string; seats: number }, fx) => {
          if (input.seats > 2) {
            return fx.fail("FlightFull", { seatsLeft: 2 });
          }
          return { id: "b_1" };
        },
      }),
    );

    const app = oke({ name: "bookings-e2e" });

    const full = await app.fetch(
      new Request("http://localhost/bookings", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 5 }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(full.status).toBe(400);
    const fullBody = (await full.json()) as {
      data: null;
      error: { code: string; data: { seatsLeft: number } };
    };
    expect(fullBody.data).toBeNull();
    if (fullBody.error.code === "FlightFull") {
      expect(fullBody.error.data.seatsLeft).toBe(2);
    } else {
      throw new Error(`expected FlightFull, got ${fullBody.error.code}`);
    }

    const invalid = await app.fetch(
      new Request("http://localhost/bookings", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 0 }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(invalid.status).toBe(422);
    const invalidBody = (await invalid.json()) as {
      data: null;
      error: { code: string };
    };
    expect(invalidBody.error.code).toBe(VALIDATION_ERROR_CODE);

    const ok = await app.fetch(
      new Request("http://localhost/bookings", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 1 }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ data: { id: "b_1" }, error: null });
  });
});

describe("AoT skips request parts the handler never reads", () => {
  // Wall-clock ratios (AoT vs dynamic) move with runner load, so they live in
  // aot.bench.ts and run in the non-gating bench job. This test asserts the
  // deterministic cause of the speed-up: the number of request parts touched.
  test("validated JSON POST", async () => {
    const schema = z.object({
      flightId: z.string().min(1),
      seats: z.number().int().min(1).max(9),
      note: z.string().max(200).optional(),
    });
    const handler = ((input: { flightId: string; seats: number }) => input) as never;
    const options = { method: "POST", path: "/bookings", handler, schema } as const;

    const aot = compileAot(options);
    const dyn = compileDynamic(options);
    expect(aot.aot).toBe(true);
    expect(dyn.aot).toBe(false);

    /** A request that counts reads of the parts a route may or may not need. */
    const counted = () => {
      const reads = { headers: 0, url: 0 };
      const real = new Request("http://localhost/bookings?utm=x", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 2, note: "window" }),
        headers: { "content-type": "application/json", cookie: "sid=abc", "x-extra": "1" },
      });
      const request = new Proxy(real, {
        get(target, key) {
          if (key === "headers") reads.headers++;
          if (key === "url") reads.url++;
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return { request, reads };
    };

    const a = counted();
    const d = counted();
    const aotResult = await aot.parseValidate(a.request, {});
    const dynResult = await dyn.parseValidate(d.request, {});

    expect(aotResult).toEqual(dynResult);
    expect(aotResult.ok).toBe(true);
    // Dynamic materialises headers, cookies and query on every request.
    expect(d.reads.headers).toBeGreaterThan(0);
    expect(d.reads.url).toBeGreaterThan(0);
    // AoT reads only what the handler uses: the body, plus the content type.
    expect(a.reads.url).toBeLessThan(d.reads.url);
    expect(a.reads.headers).toBeLessThan(d.reads.headers);
  });
});
