import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestApp, type TestApp } from "okengine/test";
import { app, type App } from "@/app";

let t: TestApp<App>;

beforeAll(async () => {
  // The vault contracts in src/vault.ts have no value under test: give them one.
  t = await createTestApp(app, {
    vaultSecrets: {
      OKE_CHANNEL_EMAIL_URL: "smtp://127.0.0.1:1025",
      SMTP_URL: "smtp://127.0.0.1:1025",
      OKE_STORE_FILES_URL: "s3://127.0.0.1/oke",
      OKE_STORE_KV_URL: "redis://127.0.0.1:6379",
      REDIS_URL: "redis://127.0.0.1:6379",
    },
  });
}, 30_000);

afterAll(async () => {
  await t.close();
});

test("boots — health flow is named main.health", async () => {
  const { data, error } = await t.api.main!.health!({});
  expect(error).toBeNull();
  expect(data).toEqual({ ok: true });
});

test("welcome route names the app and first-run paths", async () => {
  const { data, error } = await t.api.main!.root!({});
  expect(error).toBeNull();
  // `app` is the project name create-oke wrote into src/app.ts.
  expect(data).toEqual({
    ok: true,
    app: expect.any(String),
    try: ["GET /health"],
    console: "http://127.0.0.1:6533",
  });
});

/** Flag-free `app.fetch` must auto-boot. */
test("bare fetch auto-boots the public health route", async () => {
  const res = await app.fetch(new Request("http://localhost/health"));
  expect(res.status).toBe(200);
  expect(app.booted).toBe(true);
  expect(await res.json()).toEqual({ data: { ok: true }, error: null });
});
