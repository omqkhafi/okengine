/**
 * Gate binder — the KV driver behind rate limits is one the config names, and
 * in-memory counters outside `test` are announced at boot.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { gate } from "../../elements/gate.ts";
import { store } from "../../elements/store.ts";
import { oke } from "../app.ts";
import { bindGate, resetGateKvWarnForTests } from "./gate.ts";

const env = { docker: process.env.OKE_DOCKER, kv: process.env.OKE_KV_DRIVER };
const warns: string[] = [];
let spy: ReturnType<typeof spyOn<Console, "warn">>;

beforeEach(() => {
  delete process.env.OKE_DOCKER;
  delete process.env.OKE_KV_DRIVER;
  resetGateKvWarnForTests();
  warns.length = 0;
  spy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  spy.mockRestore();
  if (env.docker === undefined) delete process.env.OKE_DOCKER;
  else process.env.OKE_DOCKER = env.docker;
  if (env.kv === undefined) delete process.env.OKE_KV_DRIVER;
  else process.env.OKE_KV_DRIVER = env.kv;
});

const rateWarns = () => warns.filter((w) => w.includes("rate limits count per instance"));
const rate = () => gate.rate({ max: 5, per: "1m", keyBy: "ip" });
// The other drivers stay local so a `dev` boot needs no services.
const kv = (id: string) => ({
  drivers: { store: { kv: id }, channel: { email: "console" }, signal: "memory", clock: "frozen" },
});

describe("unknown kv driver", () => {
  for (const id of ["pglite", "reddis"]) {
    const message = `oke boot: unknown kv driver "${id}" — expected "memory", "redis" or "postgres"`;

    test(`"${id}" stops the boot of an app with no store`, async () => {
      const app = oke({ name: "t", gate: { policies: [rate()] } });
      await expect(app.boot({ env: "test", config: kv(id) })).rejects.toThrow(message);
    });

    test(`"${id}" stops the boot of an app with a store, same message`, async () => {
      const app = oke({ name: "t", gate: { policies: [rate()] }, stores: [store.kv("sessions")] });
      await expect(app.boot({ env: "test", config: kv(id) })).rejects.toThrow(message);
    });
  }

  test("OKE_KV_DRIVER follows the same rule in docker mode", async () => {
    process.env.OKE_KV_DRIVER = "reddis";
    await expect(bindGate({ gates: [rate()] }, Date.now, "dev", true)).rejects.toThrow(
      'unknown kv driver "reddis"',
    );
  });
});

describe("in-memory rate limit warning", () => {
  test("dev with a rate gate warns once per process", async () => {
    for (let i = 0; i < 2; i++) {
      const app = oke({ name: "t", gate: { policies: [rate()] } });
      await app.boot({ env: "dev", config: kv("memory") });
    }
    expect(rateWarns()).toHaveLength(1);
  });

  test("prod warns too", async () => {
    await bindGate({ gates: [rate()], config: kv("memory") }, Date.now, "prod");
    expect(rateWarns()).toHaveLength(1);
  });

  test("a rate inside gate.all counts", async () => {
    const gates = [gate.all(rate()) as never];
    await bindGate({ gates, config: kv("memory") }, Date.now, "dev");
    expect(rateWarns()).toHaveLength(1);
  });

  test("test env does not warn", async () => {
    await bindGate({ gates: [rate()], config: kv("memory") }, Date.now, "test");
    expect(rateWarns()).toHaveLength(0);
  });

  test("the warning names both shared drivers", async () => {
    await bindGate({ gates: [rate()], config: kv("memory") }, Date.now, "dev");
    expect(rateWarns()[0]).toContain("redis or postgres");
  });

  test("redis does not warn", async () => {
    await bindGate(
      { gates: [rate()], config: kv("redis"), clients: { kv: {} as never } },
      Date.now,
      "dev",
    );
    expect(rateWarns()).toHaveLength(0);
  });

  test("a policy-only app does not warn", async () => {
    const app = oke({ name: "t", gate: { policies: [gate.policy("member", () => true)] } });
    await app.boot({ env: "dev", config: kv("memory") });
    expect(rateWarns()).toHaveLength(0);
  });

  test("the auth rate presets alone warn", async () => {
    const app = oke({ name: "t", gate: { auth: { secret: "x".repeat(32) } } });
    await app.boot({ env: "dev", config: kv("memory") });
    expect(rateWarns()).toHaveLength(1);
  });
});
