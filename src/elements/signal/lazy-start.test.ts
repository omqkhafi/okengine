/** The first start of a signal runtime is shared, and `close()` closes that bus. */
import { describe, expect, test } from "bun:test";

import { memorySignalDriver } from "../../drivers/signal-memory.ts";
import type { SignalDriver } from "../../drivers/signal-types.ts";
import { createSignalRuntime } from "./runtime.ts";

/** The memory driver behind a gate, counting buses. The first `failures` opens reject. */
function gatedDriver(failures = 0) {
  const counts = { opened: 0, closed: 0 };
  const held = Promise.withResolvers<void>();
  const driver: SignalDriver = {
    ...memorySignalDriver,
    async open(options) {
      const attempt = ++counts.opened;
      await held.promise;
      if (attempt <= failures) throw new Error("not reachable");
      const bus = await memorySignalDriver.open(options);
      const close = bus.close.bind(bus);
      bus.close = async () => {
        counts.closed += 1;
        await close();
      };
      return bus;
    },
  };
  return { counts, driver, release: () => held.resolve() };
}

describe("signal runtime — first start", () => {
  test("concurrent starts open one bus; `bus` is null until it is open and after close", async () => {
    const { counts, driver, release } = gatedDriver();
    const runtime = createSignalRuntime({ driver });
    const starts = Promise.all([runtime.start(), runtime.start(), runtime.deadLetters("x")]);
    expect(runtime.bus).toBeNull();
    release();
    const [a, b] = await starts;
    expect(b).toBe(a);
    expect(runtime.bus).toBe(a);
    await runtime.close();
    expect(runtime.bus).toBeNull();
    expect(counts).toEqual({ opened: 1, closed: 1 });
  });

  test("a failed first start retries", async () => {
    const { counts, driver, release } = gatedDriver(1);
    const runtime = createSignalRuntime({ driver });
    release();
    await expect(runtime.start()).rejects.toThrow("not reachable");
    expect(runtime.bus).toBeNull();
    await runtime.start();
    await runtime.close();
    expect(counts).toEqual({ opened: 2, closed: 1 });
  });

  test("close during a start closes the bus it opened, and a later start opens another", async () => {
    const { counts, driver, release } = gatedDriver();
    const runtime = createSignalRuntime({ driver });
    const starting = runtime.start();
    const closing = runtime.close();
    await Bun.sleep(1); // the close gets as far as it can without the open
    release();
    await Promise.all([starting, closing]);
    expect(counts).toEqual({ opened: 1, closed: 1 });
    await runtime.start();
    await runtime.close();
    expect(counts).toEqual({ opened: 2, closed: 2 });
  });
});
