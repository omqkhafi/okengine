/**
 * `trusted(client, reason)` at compile time: it lifts the tenant check on raw SQL, so it
 * follows the rule of `unscoped()`. Refused in a user-facing flow or route (OKE1852),
 * allowed in a worker, Clock, CDC or operator flow with a literal reason (OKE1853
 * otherwise), and listed on the flow in the Manifest.
 */
import { describe, expect, test } from "bun:test";

import { extractFromSources } from "./extract.ts";
import { PRELUDE } from "./effects-model.fixtures.ts";

const APP = `import { oke } from "okengine"; export const app = oke({ name: "m" });`;

/** Extract one flow file; the body of `do` and the head (`on(...)` + options) vary. */
function flowSource(trigger: string, options: string, body: string): Record<string, string> {
  return {
    "src/app.ts": APP,
    "src/flows/m.ts": `
      ${PRELUDE}
      import { signal, clock, cdc, mcp } from "okengine";
      import { raw, trusted } from "okmodel/pg";
      export const f = on(${trigger}, flow("m.run", { ${options} do: async (_input, fx) => { ${body} } }));
    `,
  };
}

const CALL = `await raw(trusted(fx.store(db), "backfill search column"), "select 1", []);`;

describe("trusted(client, reason) at compile time", () => {
  test("a user flow is refused with OKE1852, naming the flow and the call site", async () => {
    const run = extractFromSources(flowSource(`http.get("/m")`, "", CALL));
    await expect(run).rejects.toThrow(/OKE1852/);
    await expect(run).rejects.toThrow(/Flow "m\.run" \(src\/flows\/m\.ts:\d+\)/);
  });

  test("a route (http.post) and an MCP tool are refused", async () => {
    await expect(extractFromSources(flowSource(`http.post("/m")`, "", CALL))).rejects.toThrow(
      /OKE1852.*\(http\)/s,
    );
    await expect(extractFromSources(flowSource(`mcp.tool("m")`, "", CALL))).rejects.toThrow(
      /OKE1852.*\(mcp\)/s,
    );
  });

  test("a call-only flow is refused: any user flow can reach it", async () => {
    const run = extractFromSources({
      "src/app.ts": APP,
      "src/flows/m.ts": `${PRELUDE}
        import { raw, trusted } from "okmodel/pg";
        export const g = flow("m.run", { do: async (_input, fx) => { ${CALL} } });`,
    });
    await expect(run).rejects.toThrow(/OKE1852.*\(call\)/s);
  });

  test("a helper the flow hands the client to is followed", async () => {
    const run = extractFromSources(
      flowSource(
        `http.get("/m")`,
        "",
        `await fill(fx.store(db)); async function fill(c) { await raw(trusted(c, "x"), "select 1", []); }`,
      ),
    );
    await expect(run).rejects.toThrow(/OKE1852/);
  });

  test("trusted taken from a namespace import is seen too", async () => {
    const run = extractFromSources({
      "src/app.ts": APP,
      "src/flows/m.ts": `
        ${PRELUDE}
        import * as pg from "okmodel/pg";
        export const f = on(http.get("/m"), flow("m.run", { do: async (_i, fx) => {
          pg.trusted(fx.store(db), "x");
        } }));`,
    });
    await expect(run).rejects.toThrow(/OKE1852/);
  });

  test.each([
    ["a Signal worker", `signal.once("job")`, ""],
    ["a Clock job", `clock.every("tick", "1h")`, ""],
    ["an operator flow", `http.get("/m")`, `plane: "operator",`],
  ])("%s may call it with a reason, and the Manifest lists it", async (_name, trigger, opts) => {
    const manifest = await extractFromSources(flowSource(trigger, opts, CALL));
    expect(manifest.flows?.["m.run"]?.trusted).toEqual([
      {
        reason: "backfill search column",
        source: expect.stringMatching(/^src\/flows\/m\.ts:\d+$/),
      },
    ]);
  });

  test("raw() on the client with no trusted() is not this rule: OKModel refuses it on a tenant client", async () => {
    const manifest = await extractFromSources(
      flowSource(`http.get("/m")`, "", `await raw(fx.store(db), "select 1", []);`),
    );
    expect(manifest.flows?.["m.run"]?.trusted).toBeUndefined();
  });

  test.each([
    ["no reason", `trusted(fx.store(db))`],
    ["an empty string", `trusted(fx.store(db), "")`],
    ["a blank string", `trusted(fx.store(db), "   ")`],
    ["a variable", `const why = "x"; trusted(fx.store(db), why)`],
  ])("a worker with %s is refused with OKE1853", async (_name, body) => {
    const run = extractFromSources(flowSource(`signal.once("job")`, "", `${body};`));
    await expect(run).rejects.toThrow(/OKE1853/);
    await expect(run).rejects.toThrow(/Flow "m\.run" \(src\/flows\/m\.ts:\d+\)/);
  });
});
