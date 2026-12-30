import { describe, expect, test } from "bun:test";

import { openOnce } from "./open-once.ts";

/** An opener the test settles by hand, counting opens and closes. */
function gated() {
  const gates: PromiseWithResolvers<void>[] = [];
  const closed: number[] = [];
  const once = openOnce(
    async () => {
      const id = gates.length;
      const gate = Promise.withResolvers<void>();
      gates.push(gate);
      await gate.promise;
      return { id };
    },
    async (opened) => {
      closed.push(opened.id);
    },
  );
  return { once, gates, closed };
}

describe("openOnce", () => {
  test("callers during the first open share it, and later ones read the value", async () => {
    const { once, gates } = gated();
    const calls = Promise.all([once.open(), once.open(), once.open()]);
    expect(once.value).toBeUndefined();
    gates[0]!.resolve();
    const [a, b, c] = await calls;
    expect(gates).toHaveLength(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(once.value).toBe(a);
    expect(await once.open()).toBe(a);
  });

  test("a failed open rejects every caller and the next call retries", async () => {
    const { once, gates } = gated();
    const calls = Promise.allSettled([once.open(), once.open()]);
    gates[0]!.reject(new Error("down"));
    expect((await calls).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    const retry = once.open();
    gates[1]!.resolve();
    expect((await retry).id).toBe(1);
  });

  test("an opener that throws before its first await is retried too", async () => {
    let runs = 0;
    const once = openOnce(() => {
      if (runs++ === 0) throw new Error("sync");
      return Promise.resolve({ runs });
    });
    await expect(once.open()).rejects.toThrow("sync");
    expect((await once.open()).runs).toBe(2);
  });

  test("close waits for the open in flight, closes once, and open works again", async () => {
    const { once, gates, closed } = gated();
    const opening = once.open();
    const closes = Promise.all([once.close(), once.close()]);
    expect(closed).toEqual([]);
    gates[0]!.resolve();
    await Promise.all([opening, closes]);
    expect(closed).toEqual([0]);
    expect(once.value).toBeUndefined();
    const again = once.open();
    gates[1]!.resolve();
    expect((await again).id).toBe(1);
    await once.close();
    expect(closed).toEqual([0, 1]);
  });

  test("close with nothing open, or after a failed open, closes nothing", async () => {
    const { once, gates, closed } = gated();
    await once.close();
    const failing = once.open().catch(() => undefined);
    const closing = once.close();
    gates[0]!.reject(new Error("down"));
    await Promise.all([failing, closing]);
    expect(closed).toEqual([]);
  });

  test("the value stays readable while the close runs", async () => {
    const seen: unknown[] = [];
    const once = openOnce(
      async () => ({ id: 1 }),
      async (opened) => {
        seen.push(once.value === opened, (await once.open()) === opened);
      },
    );
    await once.open();
    await once.close();
    expect(seen).toEqual([true, true]);
    expect(once.value).toBeUndefined();
  });
});
