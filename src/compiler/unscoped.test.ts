/**
 * `unscoped(reason)` at compile time: refused in a user-facing flow or route
 * (OKE1850), allowed in a worker, Clock, CDC or operator flow with a literal
 * reason (OKE1851 otherwise), and listed on the flow in the Manifest.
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
      export const f = on(${trigger}, flow("m.run", { ${options} do: async (_input, fx) => { ${body} } }));
    `,
  };
}

const CALL = `await fx.store(db).unscoped("rebuild search index").tasks.find({ limit: 5 });`;

describe("unscoped(reason) at compile time", () => {
  test("a user flow is refused with OKE1850, naming the flow and the call site", async () => {
    const run = extractFromSources(flowSource(`http.get("/m")`, "", CALL));
    await expect(run).rejects.toThrow(/OKE1850/);
    await expect(run).rejects.toThrow(/Flow "m\.run" \(src\/flows\/m\.ts:\d+\)/);
  });

  test("a route (http.post) is refused", async () => {
    const run = extractFromSources(flowSource(`http.post("/m")`, "", CALL));
    await expect(run).rejects.toThrow(/OKE1850.*\(http\)/s);
  });

  test("an MCP tool is refused", async () => {
    const run = extractFromSources(flowSource(`mcp.tool("m")`, "", CALL));
    await expect(run).rejects.toThrow(/OKE1850.*\(mcp\)/s);
  });

  test("a call-only flow is refused: any user flow can reach it", async () => {
    const run = extractFromSources({
      "src/app.ts": APP,
      "src/flows/m.ts": `${PRELUDE}
        export const g = flow("m.run", { do: async (_input, fx) => { ${CALL} } });`,
    });
    await expect(run).rejects.toThrow(/OKE1850.*\(call\)/s);
  });

  test("a helper the flow hands the client to is followed", async () => {
    const run = extractFromSources(
      flowSource(
        `http.get("/m")`,
        "",
        `await rebuild(fx.store(db)); async function rebuild(c) { await c.unscoped("x").tasks.find({ limit: 1 }); }`,
      ),
    );
    await expect(run).rejects.toThrow(/OKE1850/);
  });

  test.each([
    ["a Signal worker", `signal.once("job")`, ""],
    ["a Clock job", `clock.every("tick", "1h")`, ""],
    ["an operator flow", `http.get("/m")`, `plane: "operator",`],
  ])("%s may call it with a reason, and the Manifest lists it", async (_name, trigger, opts) => {
    const manifest = await extractFromSources(flowSource(trigger, opts, CALL));
    expect(manifest.flows?.["m.run"]?.unscoped).toEqual([
      { reason: "rebuild search index", source: expect.stringMatching(/^src\/flows\/m\.ts:\d+$/) },
    ]);
  });

  test("a flow with no unscoped() call has no unscoped field", async () => {
    const manifest = await extractFromSources(
      flowSource(`http.get("/m")`, "", `await fx.store(db).tasks.find({ limit: 1 });`),
    );
    expect(manifest.flows?.["m.run"]?.unscoped).toBeUndefined();
  });

  test.each([
    ["no argument", `fx.store(db).unscoped()`],
    ["an empty string", `fx.store(db).unscoped("")`],
    ["a blank string", `fx.store(db).unscoped("   ")`],
    ["a variable", `const why = "x"; fx.store(db).unscoped(why)`],
    ["a destructured unscoped", `const { unscoped } = fx.store(db); unscoped("x")`],
  ])("a worker with %s is refused with OKE1851", async (_name, body) => {
    const run = extractFromSources(flowSource(`signal.once("job")`, "", `${body};`));
    await expect(run).rejects.toThrow(/OKE1851/);
    await expect(run).rejects.toThrow(/Flow "m\.run" \(src\/flows\/m\.ts:\d+\)/);
  });
});
