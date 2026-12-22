/**
 * `oke db` CLI wrappers.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFx } from "../kernel/fx.ts";
import { defineSeed, type SeedFn } from "../elements/store/seed.ts";
import { EXIT_OK, EXIT_USAGE } from "./exit.ts";
import { dbCli, executeSeedDef, runDb, runSeed, runSeedFns } from "./db.ts";

describe("oke db", () => {
  test("help lists subcommands", async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (msg?: unknown) => {
      lines.push(String(msg ?? ""));
    };
    try {
      const code = await dbCli(["--help"]);
      expect(code).toBe(EXIT_OK);
      expect(lines.join("\n")).toContain("push");
      expect(lines.join("\n")).toContain("generate");
      expect(lines.join("\n")).toContain("migrate");
      expect(lines.join("\n")).toContain("seed");
      expect(lines.join("\n")).toContain("oke schema generate");
    } finally {
      console.log = orig;
    }
  });

  test("an app not on OKModel is refused, and nothing is emitted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oke-db-"));
    try {
      for (const sub of ["push", "generate", "migrate", "status", "check"] as const) {
        const out: string[] = [];
        const code = await runDb(sub, { cwd: dir, env: "test", write: (t) => out.push(t) });
        expect(code).toBe(EXIT_USAGE);
        expect(out.join("")).toContain("this app is not on OKModel");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("studio and --config are gone", async () => {
    expect(await dbCli(["studio"])).toBe(EXIT_USAGE);
    expect(await dbCli(["push", "--config", "drizzle.config.ts"])).toBe(EXIT_USAGE);
  });
});

describe("oke db seed", () => {
  function trackingDef(order: string[]) {
    const a: SeedFn = async function a() {
      order.push("a");
    };
    const b: SeedFn = async function b() {
      order.push("b");
    };
    const dev: SeedFn = async function seedDev() {
      order.push("dev");
    };
    const prod: SeedFn = async function seedProd() {
      order.push("prod");
    };
    return defineSeed({
      essential: [a, b],
      dev,
      prod,
    });
  }

  async function seedWith(
    env: "dev" | "test" | "prod",
    extras: Parameters<typeof runSeed>[0] = {},
  ) {
    const order: string[] = [];
    const out: string[] = [];
    const code = await runSeed({
      env,
      seedDef: trackingDef(order),
      createFx: async () => ({
        fx: createFx({ flow: "oke.db.seed.test" }),
        stop: async () => {},
      }),
      write: (t) => out.push(t),
      force: true,
      ...extras,
    });
    return { code, order, out: out.join("") };
  }

  test("essential array order is execution order", async () => {
    const { code, order, out } = await seedWith("dev");
    expect(code).toBe(EXIT_OK);
    expect(order.slice(0, 2)).toEqual(["a", "b"]);
    expect(out).toContain("oke db seed: essential a");
    expect(out).toContain("oke db seed: ok");
  });

  test("dev runs essential + dev, never prod", async () => {
    const { order } = await seedWith("dev");
    expect(order).toEqual(["a", "b", "dev"]);
  });

  test("prod runs essential + prod, never dev", async () => {
    const { order } = await seedWith("prod");
    expect(order).toEqual(["a", "b", "prod"]);
  });

  test("test runs essential only", async () => {
    const { order, out } = await seedWith("test");
    expect(order).toEqual(["a", "b"]);
    expect(out).toContain("essential only");
  });

  test("prod without --force requires confirmEnv", async () => {
    const out: string[] = [];
    let asked = false;
    const code = await runSeed({
      env: "prod",
      force: false,
      stdinIsTTY: true,
      seedDef: defineSeed({ essential: async () => {} }),
      createFx: async () => ({
        fx: createFx({ flow: "oke.db.seed.test" }),
        stop: async () => {},
      }),
      confirmEnv: async () => {
        asked = true;
        return false;
      },
      write: (t) => out.push(t),
    });
    expect(asked).toBe(true);
    expect(code).toBe(EXIT_USAGE);
    expect(out.join("")).toContain("cancelled");
  });

  test("prod with --force skips confirm", async () => {
    let asked = false;
    const { code } = await seedWith("prod", {
      force: true,
      confirmEnv: async () => {
        asked = true;
        return false;
      },
    });
    expect(asked).toBe(false);
    expect(code).toBe(EXIT_OK);
  });

  test("dev confirm proceeds when confirmEnv returns true", async () => {
    const out: string[] = [];
    const order: string[] = [];
    const code = await runSeed({
      env: "dev",
      force: false,
      stdinIsTTY: true,
      seedDef: trackingDef(order),
      createFx: async () => ({
        fx: createFx({ flow: "oke.db.seed.test" }),
        stop: async () => {},
      }),
      confirmEnv: async (env, target) => {
        expect(env).toBe("dev");
        expect(target.length).toBeGreaterThan(0);
        return true;
      },
      write: (t) => out.push(t),
    });
    expect(code).toBe(EXIT_OK);
    expect(order).toEqual(["a", "b", "dev"]);
    expect(out.join("")).toContain("oke db seed:");
  });

  test("runSeedFns ignores void index upserts when tallying", async () => {
    const out: string[] = [];
    const fx = {
      store: (ref: unknown) =>
        ref === "sql"
          ? { upsert: async () => ({ status: "changed" as const }) }
          : { upsert: async () => undefined },
    } as unknown as ReturnType<typeof createFx>;
    await runSeedFns(
      "dev",
      [
        async function volume(seedFx) {
          const sql = seedFx.store("sql" as never) as unknown as {
            upsert: () => Promise<unknown>;
          };
          const index = seedFx.store("index" as never) as unknown as {
            upsert: () => Promise<unknown>;
          };
          await sql.upsert();
          await index.upsert();
        },
      ],
      fx,
      (t) => out.push(t),
    );
    expect(out.join("")).toContain("dev volume — upserted 0 · changed 1 · already-existed 0");
  });

  test("runSeedFns tallies kv.set as keys", async () => {
    const out: string[] = [];
    const fx = {
      store: () => ({
        set: async () => undefined,
      }),
    } as unknown as ReturnType<typeof createFx>;
    await runSeedFns(
      "dev",
      [
        async function volume(seedFx) {
          const kv = seedFx.store("kv" as never) as unknown as {
            set: (key: string, value: unknown) => Promise<void>;
          };
          await kv.set("ENG-12", { title: "SSO" });
          await kv.set("ENG-14", { title: "Polish" });
        },
      ],
      fx,
      (t) => out.push(t),
    );
    expect(out.join("")).toContain(
      "dev volume — upserted 0 · changed 0 · already-existed 0 · keys 2",
    );
  });

  test("executeSeedDef is the category source of truth", async () => {
    const order: string[] = [];
    const out: string[] = [];
    const fx = createFx({ flow: "x" });
    await executeSeedDef(trackingDef(order), "prod", fx, (t) => out.push(t));
    expect(order).toEqual(["a", "b", "prod"]);
  });
});
