import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestApp, type TestApp } from "okengine/test";
import { app, type App } from "@/app";
import { db } from "@/core";
import { seedTables, workspace } from "@/db/seed";
import { TEST_SECRETS } from "./secrets.ts";
// The seed runs with the privileged fx `oke db seed` builds; the harness has no public handle on it.
import { createFx } from "../../../src/kernel/fx.ts";

let t: TestApp<App>;

beforeAll(async () => {
  t = await createTestApp(app, { vaultSecrets: TEST_SECRETS });
});
afterAll(async () => {
  await t.close();
});

function seedFx() {
  return createFx({
    flow: "oke.db.seed",
    storeRuntime: t.app.bootResult!.store!,
    rlsBypass: true,
  });
}

test("the featured story and the volume seed into the OKModel store, and re-seed in place", async () => {
  const fx = seedFx();
  await workspace(fx);
  await seedTables(fx);
  const { tasks, projects, spaces } = fx.store(db);
  const before = {
    tasks: await tasks.count({}),
    projects: await projects.count({}),
    spaces: await spaces.count({}),
  };
  expect(before.tasks).toBeGreaterThan(100);
  expect(before.projects).toBeGreaterThan(0);

  await workspace(fx);
  await seedTables(fx);
  expect(await tasks.count({})).toBe(before.tasks);
  expect(await projects.count({})).toBe(before.projects);
});
