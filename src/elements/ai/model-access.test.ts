/** The first open of a model client is shared by the runs that need it. */
import { expect, test } from "bun:test";

import type { AiDriver, AiModelClient } from "../../drivers/ai-types.ts";
import type { McpClient } from "./mcp-client.ts";
import { createModelAccess } from "./runtime/model-access.ts";

test("concurrent first calls open one client per model, and a failed open retries", async () => {
  const opened: string[] = [];
  let failures = 1;
  const driver: AiDriver = {
    id: "mock",
    async open(options) {
      const model = options?.model ?? "";
      opened.push(model);
      await Promise.resolve();
      if (model === "slow" && failures-- > 0) throw new Error("not reachable");
      return { driverId: "mock", model } as AiModelClient;
    },
  } as AiDriver;
  const { clientFor } = createModelAccess(
    { defaultDriver: driver },
    new Map(),
    {} as unknown as McpClient,
  );

  const [a, b, c] = await Promise.all([clientFor("smart"), clientFor("smart"), clientFor("fast")]);
  expect(b).toBe(a);
  expect(c).not.toBe(a);
  expect(await clientFor("smart")).toBe(a);
  expect(opened).toEqual(["smart", "fast"]);

  await expect(clientFor("slow")).rejects.toThrow("not reachable");
  expect((await clientFor("slow")).model).toBe("slow");
});
