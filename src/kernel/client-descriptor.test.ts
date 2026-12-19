/**
 * Client descriptor printing — schema type strings are cached per object.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { AnyFlowDef } from "./flow.ts";
import type { RuntimeRouteMap } from "./adopt-routes.ts";
import { buildClientDescriptor } from "./client-descriptor.ts";

const FLOW_COUNT = 64;

/** JSON Schema conversions run by the printer; a cache hit leaves this unchanged. */
let conversions = 0;

/** Count each `toJSONSchema` call on a schema, so the cache is asserted by work done, not time. */
function counted<T extends { toJSONSchema: () => unknown }>(schema: T): T {
  const original = schema.toJSONSchema.bind(schema);
  schema.toJSONSchema = () => {
    conversions++;
    return original();
  };
  return schema;
}

function fieldSchema() {
  return counted(
    z.object({
      id: z.string().uuid(),
      title: z.string().min(1).max(120),
      tags: z.array(z.string()),
      count: z.number().int().nonnegative(),
    }),
  );
}

function fixture(): {
  routes: RuntimeRouteMap;
  flows: Map<string, AnyFlowDef>;
} {
  const routes: RuntimeRouteMap = { app: {} };
  const flows = new Map<string, AnyFlowDef>();
  for (let i = 0; i < FLOW_COUNT; i++) {
    const name = `flow${i}`;
    routes.app![name] = { method: "GET", path: `/${name}` };
    flows.set(`app.${name}`, {
      in: fieldSchema(),
      out: counted(
        z.object({
          id: z.string(),
          title: z.string(),
          createdAt: z.iso.datetime(),
        }),
      ),
    } as AnyFlowDef);
  }
  return { routes, flows };
}

describe("schemaToTsString cache", () => {
  test("a second pass over the same schema objects skips reprinting them", () => {
    const { routes, flows } = fixture();

    // Count conversions instead of timing them: a cache hit is "no toJSONSchema call".
    conversions = 0;
    const cold = buildClientDescriptor(routes, flows);
    const coldCalls = conversions;
    expect(coldCalls).toBeGreaterThanOrEqual(FLOW_COUNT * 2);

    const warm = buildClientDescriptor(routes, flows);
    expect(warm).toEqual(cold);
    expect(cold.routes.app?.flow0?.in).toContain("title");
    expect(conversions).toBe(coldCalls);

    const previous = flows.get("app.flow0");
    flows.set("app.flow0", {
      in: counted(z.object({ id: z.string(), extra: z.boolean() })),
      out: previous?.out,
    } as AnyFlowDef);

    const touched = buildClientDescriptor(routes, flows);
    expect(touched.routes.app?.flow0?.in).toContain("extra");
    expect(touched.routes.app?.flow1?.in).toBe(warm.routes.app?.flow1?.in);
    // Only the replaced schema is converted again; its `out` is the cached object.
    expect(conversions - coldCalls).toBe(1);
  });
});
