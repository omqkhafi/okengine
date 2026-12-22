/**
 * Auto-push policy.
 */

import { describe, expect, test } from "bun:test";
import { createDebouncedRunner, resolveDevAutoPush } from "./db-auto-push.ts";

describe("resolveDevAutoPush", () => {
  test("default on", () => {
    expect(resolveDevAutoPush({})).toBe(true);
  });

  test("docker flag ignored (always-compose)", () => {
    expect(resolveDevAutoPush({ docker: true })).toBe(true);
  });

  test("off for --no-db-push", () => {
    expect(resolveDevAutoPush({ noDbPush: true })).toBe(false);
  });

  test("off when config.db.autoPush is false", () => {
    expect(resolveDevAutoPush({ configAutoPush: false })).toBe(false);
  });
});

describe("createDebouncedRunner", () => {
  test("coalesces rapid triggers", async () => {
    let count = 0;
    const runner = createDebouncedRunner(() => {
      count++;
    }, 40);
    runner.trigger();
    runner.trigger();
    runner.trigger();
    expect(count).toBe(0);
    await Bun.sleep(80);
    expect(count).toBe(1);
    runner.cancel();
  });
});
