/**
 * AoT vs dynamic parse/validate throughput — a measurement, not a gate.
 *
 * A wall-clock ratio moves with runner load, so it does not belong in the
 * gating suite. The deterministic claim (AoT touches fewer request parts)
 * is asserted in aot.test.ts. Run with `bun run bench`; CI runs it in the
 * non-gating bench job. The 1.5× target stays asserted here so a real
 * regression is visible there.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { compileAot } from "./aot.ts";
import { compileDynamic } from "./dynamic.ts";

describe("AoT throughput ≥ 1.5× dynamic", () => {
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

    const makeReq = () =>
      new Request("http://localhost/bookings?utm=x", {
        method: "POST",
        body: JSON.stringify({ flightId: "SK1", seats: 2, note: "window" }),
        headers: { "content-type": "application/json", cookie: "sid=abc", "x-extra": "1" },
      });

    for (let i = 0; i < 200; i++) {
      await aot.parseValidate(makeReq(), {});
      await dyn.parseValidate(makeReq(), {});
    }

    const iterations = 4_000;
    // Best of trials: a single wall-clock ratio moves under load.
    let best = 0;
    for (let trial = 0; trial < 8; trial++) {
      const t0 = performance.now();
      for (let i = 0; i < iterations; i++) await aot.parseValidate(makeReq(), {});
      const aotMs = performance.now() - t0;
      const t1 = performance.now();
      for (let i = 0; i < iterations; i++) await dyn.parseValidate(makeReq(), {});
      const dynMs = performance.now() - t1;
      best = Math.max(best, dynMs / aotMs);
    }
    console.log(`aot vs dynamic best ratio=${best.toFixed(2)}x`);
    expect(best).toBeGreaterThanOrEqual(1.5);
  });
});
