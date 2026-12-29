/** The prune loop: when it calls, when it stops, and what a failure does. */
import { describe, expect, test } from "bun:test";

import { AUDIT_PRUNE_BATCH } from "./audit-batch.ts";
import { startAuditPrune } from "./audit-prune.ts";

/** Wait until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(1);
}

describe("startAuditPrune", () => {
  test("calls at start, again while a batch comes back full, and on the timer", async () => {
    const counts = [AUDIT_PRUNE_BATCH, AUDIT_PRUNE_BATCH, 3];
    let calls = 0;
    const prune = startAuditPrune(async () => counts[calls++] ?? 0, { intervalMs: 5 });
    await until(() => calls >= 4);
    await prune.stop();
    const after = calls;
    await Bun.sleep(20);
    expect(calls).toBe(after);
  });

  test("a failure is a warning, and the next run tries again", async () => {
    const warnings: string[] = [];
    let calls = 0;
    const prune = startAuditPrune(
      async () => {
        if (calls++ === 0) throw new Error("no connection");
        return 0;
      },
      { intervalMs: 5, warn: (message) => warnings.push(message) },
    );
    await until(() => calls >= 2);
    await prune.stop();
    expect(warnings).toEqual([expect.stringContaining("no connection")]);
  });

  test("stop waits out the batch in flight and takes no other", async () => {
    const gate = Promise.withResolvers<number>();
    let calls = 0;
    const prune = startAuditPrune(() => (calls++, gate.promise));
    let stopped = false;
    const stopping = prune.stop().then(() => (stopped = true));
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    gate.resolve(AUDIT_PRUNE_BATCH);
    await stopping;
    expect(calls).toBe(1);
  });
});
