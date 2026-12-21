/**
 * Effect inference for the OKModel client: `fx.store(db).<table>.<method>(…)`.
 *
 * Each row of `PATTERNS` is a call the audit found; before this pass 15 of the
 * 18 OKModel-shaped ones inferred `{}`, which becomes a deny-all token and turns
 * idempotency off. The old handle's chains (`select().from(t)`) are covered by
 * the existing suites and stay on their own path.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { extractFromSources } from "./extract.ts";
import { infer, PATTERNS } from "./effects-model.fixtures.ts";

let warn: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn?.mockRestore());

describe("OKModel client call patterns", () => {
  test("the table has at least eighteen patterns", () => {
    expect(PATTERNS.length).toBeGreaterThanOrEqual(18);
  });

  for (const pattern of PATTERNS) {
    test(pattern.name, async () => {
      const { effects, warnings } = await infer(pattern.body, pattern.extra, pattern.plane);
      expect(effects.reads ?? []).toEqual([...(pattern.reads ?? [])]);
      expect(effects.writes ?? []).toEqual([...(pattern.writes ?? [])]);
      expect(warnings).toEqual([]);
    });
  }
});

describe("fx.live(table, { query })", () => {
  for (const [name, body] of [
    ["a table of the client", `return fx.live(fx.store(db).tasks, { query: { limit: 5 } });`],
    [
      "a destructured table",
      `const { tasks } = fx.store(db); return fx.live(tasks, { query: { limit: 5 }, afterId: "x" });`,
    ],
  ] as const) {
    test(`${name} is a read of that table, and no signal read`, async () => {
      const { effects, warnings } = await infer(body);
      expect(effects).toEqual({ reads: ["sql:tasks"] });
      expect(warnings).toEqual([]);
    });
  }
});

describe("what inference cannot place", () => {
  test("a computed table key is a broad read and write of the store, with a warning", async () => {
    const { effects, warnings } = await infer(
      `const name = fx.input.table; await fx.store(db)[name].find({ limit: 1 });`,
    );
    expect(effects.reads).toEqual(["sql:db"]);
    expect(effects.writes).toEqual(["sql:db"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('flow "m.run"');
    expect(warnings[0]).toContain("computed key");
    expect(warnings[0]).toMatch(/src\/flows\/m\.ts:\d+/);
  });

  test("a client passed to a callee inference cannot resolve is broad", async () => {
    const { effects, warnings } = await infer(`await mystery(fx.store(db));`);
    expect(effects).toEqual({ reads: ["sql:db"], writes: ["sql:db"] });
    expect(warnings[0]).toContain('"mystery"');
  });

  test("a returned client is broad", async () => {
    const { effects, warnings } = await infer(`return fx.store(db);`);
    expect(effects).toEqual({ reads: ["sql:db"], writes: ["sql:db"] });
    expect(warnings[0]).toContain("escape");
  });

  test("a destructured tx is broad", async () => {
    const { effects, warnings } = await infer(
      `const { tx } = fx.store(db); await tx(async () => {});`,
    );
    expect(effects).toEqual({ reads: ["sql:db"], writes: ["sql:db"] });
    expect(warnings[0]).toContain('"tx"');
  });

  test("a branch that picks the table is broad on that call only", async () => {
    const { effects, warnings } = await infer(
      `const s = fx.store(db); const t = fx.input.a ? s.tasks : s.projects; await t.find({ limit: 1 }); await s.tasks.insert({ title: "x" });`,
    );
    expect(effects.reads).toEqual(["sql:db"]);
    expect(effects.writes).toEqual(["sql:db", "sql:tasks"]);
    expect(warnings).toHaveLength(1);
  });

  test("a flow that never touches the store infers nothing and warns nothing", async () => {
    const { effects, warnings } = await infer(`return { ok: true };`);
    expect(effects).toEqual({});
    expect(warnings).toEqual([]);
  });
});

describe("old-form stores", () => {
  test("select().from(t) still names its table, and the model pass adds nothing", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const manifest = await extractFromSources({
        "src/app.ts": `import { oke } from "okengine"; export const app = oke({ name: "old" });`,
        "src/flows/o.ts": `
          import { on, flow, http, store, field } from "okengine";
          export const old = store.sql("old", {});
          export const notes = store.schema.table("notes", { id: field.text().primaryKey() });
          export const f = on(http.get("/o"), flow("o.run", {
            do: async (_i, fx) => { await fx.store(old).select().from(notes); await fx.store(old).insert(notes).values({ id: "a" }); },
          }));
        `,
      });
      const found = manifest.flows?.["o.run"]?.effects;
      expect(found?.reads).toEqual(["sql:notes"]);
      expect(found?.writes).toEqual(["sql:notes"]);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("OKE1902"))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("a namespace-schema store keeps the old chain reads", async () => {
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const manifest = await extractFromSources({
        "src/app.ts": `import { oke } from "okengine"; export const app = oke({ name: "ns" });`,
        "src/flows/n.ts": `
          import { on, flow, http, store } from "okengine";
          import * as tables from "./tables";
          import { notes } from "./tables";
          export const db = store.sql("db", { schema: tables });
          export const f = on(http.get("/n"), flow("n.run", {
            do: async (_i, fx) => { await fx.store(db).select().from(notes); },
          }));
        `,
      });
      expect(manifest.flows?.["n.run"]?.effects?.reads).toEqual(["sql:notes"]);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("OKE1902"))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
