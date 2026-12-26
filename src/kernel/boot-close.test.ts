/**
 * A failed start closes what boot opened, throws the error unchanged, and leaves
 * the app able to start again.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { VaultDriver } from "../drivers/vault-types.ts";
import { memoryRunsDriver } from "../runs/index.ts";
import type { RunsDriver } from "../runs/types.ts";
import { createSignalRuntime } from "../elements/signal.ts";
import { memorySignalDriver } from "../drivers/signal-memory.ts";
import { vault } from "../elements/vault.ts";
import { oke } from "./app.ts";
import { bootApplication } from "./boot.ts";
import { flow, resetFlowSeq } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const boom = new Error("runs store cannot open");

/** A vault layer and a runs store that count their opens and closes. */
function probes() {
  const seen = { vaultOpen: 0, vaultClosed: 0, runsOpen: 0, runsClosed: 0 };
  const state = { broken: false, closeFails: false };
  const vaultDriver: VaultDriver = {
    id: "memory",
    open: async () => {
      seen.vaultOpen += 1;
      return {
        driverId: "memory",
        get: () => "value",
        names: () => ["TOKEN"],
        close: async () => {
          seen.vaultClosed += 1;
          if (state.closeFails) throw new Error("close failed too");
        },
      };
    },
  };
  const runsDriver: RunsDriver = {
    id: "memory",
    open: async (options) => {
      if (state.broken) throw boom;
      seen.runsOpen += 1;
      const inner = await memoryRunsDriver.open(options);
      return {
        ...inner,
        close: async () => {
          seen.runsClosed += 1;
          await inner.close();
        },
      };
    },
  };
  const options = {
    env: "test" as const,
    secrets: [vault("TOKEN", { description: "probe" })],
    vault: { chain: [{ driver: vaultDriver }] },
    runs: { driver: runsDriver },
  };
  return { seen, state, options };
}

const caught = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable("the start should fail"),
    (error: unknown) => error,
  );

describe("a failed start", () => {
  afterEach(() => {
    resetBindings();
    resetFlowSeq();
  });

  test("closes what boot opened and throws the error unchanged", async () => {
    const { seen, state, options } = probes();
    state.broken = true;
    expect(await caught(bootApplication(options))).toBe(boom);
    expect(seen.vaultClosed).toBe(1);
  });

  test("a close that fails is logged and never replaces the boot error", async () => {
    const { state, options } = probes();
    state.broken = true;
    state.closeFails = true;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await caught(bootApplication(options))).toBe(boom);
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });

  test("leaves a runtime the caller passed in to the caller", async () => {
    const { state, options } = probes();
    state.broken = true;
    const signal = createSignalRuntime({ driver: memorySignalDriver, now: () => 0 });
    const close = spyOn(signal, "close");
    expect(await caught(bootApplication({ ...options, elements: { signal } }))).toBe(boom);
    expect(close).not.toHaveBeenCalled();
    await signal.close();
  });

  test("close() after a good start closes the same list", async () => {
    const { seen, options } = probes();
    const result = await bootApplication(options);
    await result.close();
    expect(seen.vaultClosed).toBe(1);
  });

  test("boot() works once the cause is fixed, and stop() in between does nothing", async () => {
    const { seen, state, options } = probes();
    state.broken = true;
    const app = oke({ name: "boot-close", env: "test" });
    expect(await caught(app.boot(options))).toBe(boom);
    await app.stop();
    expect(app.booted).toBe(false);

    state.broken = false;
    await app.boot(options);
    expect(app.booted).toBe(true);
    expect(seen.runsOpen).toBe(1);
    await app.stop();
  });

  test("a lazy start does not retry on every request", async () => {
    const { seen, state, options } = probes();
    state.broken = true;
    on(http.get("/ping").public(), flow("boot-close.ping", { do: () => ({ ok: true }) }));
    const app = oke({
      name: "boot-close",
      env: "test",
      secrets: options.secrets,
      vault: options.vault,
      runs: options.runs,
    });
    const request = () => app.fetch(new Request("http://localhost/ping"));
    await request().catch(() => undefined);
    await request().catch(() => undefined);
    expect(seen.vaultOpen).toBe(1);
  });

  test("a failure after the elements are bound stops the whole app", async () => {
    const { seen, options } = probes();
    const app = oke({ name: "boot-close", env: "test" });
    // Declared decisions need a project root for their lockfile: checked after bootApplication.
    const root = process.env["OKE_ROOT_DIR"];
    delete process.env["OKE_ROOT_DIR"];
    try {
      const error = await caught(
        app.boot({ ...options, manifest: { ai: { decisions: { triage: {} } } } as never }),
      );
      expect(String(error)).toContain("decision lockfile cannot load");
    } finally {
      if (root !== undefined) process.env["OKE_ROOT_DIR"] = root;
    }
    expect(app.booted).toBe(false);
    expect(app.readyState).toBe("booting");
    expect(seen.vaultClosed).toBe(1);
    await app.stop();
  });
});
