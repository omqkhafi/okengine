/**
 * `oke({...})` auto-populates `stores` / `secrets` / `signals` / `clocks` /
 * `gate.policies` / `channel.templates` from the same kind of
 * module-evaluation registry already proven for `on()`'s trigger drain
 * (`registry-isolation.test.ts`).
 *
 * `store.*`, `vault.secret`, `signal()`, `clock()`, `gate.policy` / `.scope`
 * / `.rate`, and medium-binder `.template()` push into a shared registry
 * (`src/kernel/element-registries.ts`) at call time — zero change to how
 * developers call them. `oke()` drains it at construction under the same
 * `registry: "consume" | "keep" | "ignore"` switch that already governs
 * bindings.
 */

import { describe, expect, test } from "bun:test";
import { schema, t, table } from "okmodel/pg";
import { channel, resetChannelTemplates } from "../elements/channel/declare.ts";
import { clock } from "../elements/clock/declare.ts";
import { gate } from "../elements/gate/declare.ts";
import { signal } from "../elements/signal/declare.ts";
import { store } from "../elements/store/declare.ts";
import { vault } from "../elements/vault/declare.ts";
import { oke } from "./app.ts";
import { flow } from "./flow.ts";
import { on, resetBindings } from "./on.ts";
import { http } from "./triggers.ts";

const appSchema = schema({ tables: [table("notes", { id: t.text().primaryKey() })] });

describe("oke() auto-registry — stores/secrets/signals/clocks/gates/channel.templates/ai", () => {
  test("before/after: zero explicit arrays boots identically to the explicit-array form", async () => {
    resetBindings();

    // "before" — today's explicit-array form (registry: "ignore" so this
    // app cannot see anything auto-drained; proves the old path is unchanged).
    const dbBefore = store.sql("before-app", { schema: appSchema });
    const filesBefore = store.files("before-uploads");
    const secretBefore = vault.secret("BEFORE_WEBHOOK_SECRET", { dev: "dev-secret-before" });
    const signalBefore = signal.once("before-note-created", { optional: true });
    const mailBefore = channel.email({ from: "Before <before@localhost>" });
    const templateBefore = mailBefore.template("before-note-created");

    const beforeFlow = flow("before.onCreated", {
      effects: {
        secrets: ["BEFORE_WEBHOOK_SECRET"],
        emits: ["before-note-created"],
        sends: ["before-note-created"],
      },
      do: async (_input, fx) => {
        const secret = await fx.vault.get(secretBefore);
        await fx.emit(signalBefore, {});
        await fx.send(templateBefore, { to: "you@localhost", data: {} });
        return { secret };
      },
    });
    on(http.post("/before"), beforeFlow);

    const appBefore = oke({
      name: "before-app",
      registry: "ignore",
      bindings: [{ trigger: http.post("/before"), flow: beforeFlow }],
      gate: { unguardedHttp: "allow" },
      vault: { allowDevFallbacks: true },
      stores: [dbBefore, filesBefore],
      secrets: [secretBefore],
      signals: [signalBefore],
      channel: { templates: [templateBefore] },
      startScheduler: false,
    });

    // "after" — same shape, zero explicit arrays; registry auto-populates.
    // Declared (and registered) for their side effect only — never passed
    // to `oke()` directly, proving the registry alone carries them.
    store.sql("after-app", { schema: appSchema });
    store.files("after-uploads");
    const secretAfter = vault.secret("AFTER_WEBHOOK_SECRET", { dev: "dev-secret-after" });
    const signalAfter = signal.once("after-note-created", { optional: true });
    const mailAfter = channel.email({ from: "After <after@localhost>" });
    const templateAfter = mailAfter.template("after-note-created");

    const afterFlow = flow("after.onCreated", {
      effects: {
        secrets: ["AFTER_WEBHOOK_SECRET"],
        emits: ["after-note-created"],
        sends: ["after-note-created"],
      },
      do: async (_input, fx) => {
        const secret = await fx.vault.get(secretAfter);
        await fx.emit(signalAfter, {});
        await fx.send(templateAfter, { to: "you@localhost", data: {} });
        return { secret };
      },
    });
    resetBindings();
    on(http.post("/after"), afterFlow);

    const appAfter = oke({
      name: "after-app",
      gate: { unguardedHttp: "allow" },
      vault: { allowDevFallbacks: true },
      startScheduler: false,
      // No stores / secrets / signals / channel — registry supplies them.
    });

    await appBefore.boot({ env: "test", unguardedHttp: "allow" });
    await appAfter.boot({ env: "test", unguardedHttp: "allow" });

    // Both boots resolved the same shape from stores → secrets → signals → channel.
    expect(appBefore.bootResult?.store?.declarations.has("sql:before-app")).toBe(true);
    expect(appBefore.bootResult?.store?.declarations.has("files:before-uploads")).toBe(true);
    expect(appAfter.bootResult?.store?.declarations.has("sql:after-app")).toBe(true);
    expect(appAfter.bootResult?.store?.declarations.has("files:after-uploads")).toBe(true);

    expect(appBefore.bootResult?.vault?.contracts.has("BEFORE_WEBHOOK_SECRET")).toBe(true);
    expect(appAfter.bootResult?.vault?.contracts.has("AFTER_WEBHOOK_SECRET")).toBe(true);
    expect(appBefore.bootResult?.vault?.read("BEFORE_WEBHOOK_SECRET")).toBe("dev-secret-before");
    expect(appAfter.bootResult?.vault?.read("AFTER_WEBHOOK_SECRET")).toBe("dev-secret-after");

    expect(appBefore.bootResult?.signal?.declarations.has("before-note-created")).toBe(true);
    expect(appAfter.bootResult?.signal?.declarations.has("after-note-created")).toBe(true);

    expect(appBefore.bootResult?.channel?.templates.has("before-note-created")).toBe(true);
    expect(appAfter.bootResult?.channel?.templates.has("after-note-created")).toBe(true);

    // Same flow execution shape through the real HTTP path either way —
    // both resolve, emit, and send successfully; the secret value itself
    // comes back redacted (fx output redaction), same on both sides.
    const resBefore = await appBefore.fetch(
      new Request("http://localhost/before", { method: "POST" }),
    );
    const resAfter = await appAfter.fetch(
      new Request("http://localhost/after", { method: "POST" }),
    );
    expect(resBefore.status).toBe(200);
    expect(resAfter.status).toBe(200);
    const bodyBefore = (await resBefore.json()) as { data: { secret: string } };
    const bodyAfter = (await resAfter.json()) as { data: { secret: string } };
    expect(bodyBefore.data.secret).toBe(bodyAfter.data.secret);
  });

  test("explicit passing is additive, never silently ignored — same object via both paths is deduped, not doubled", async () => {
    const db = store.sql("dedup-app", { schema: appSchema });

    // `db` is already sitting in the registry from the call above *and*
    // passed explicitly — must not double-register / conflict.
    const app = oke({
      name: "dedup-app",
      autoBoot: false,
      stores: [db],
      startScheduler: false,
    });

    await app.boot({ env: "test", unguardedHttp: "allow" });
    expect(app.bootResult?.store?.declarations.has("sql:dedup-app")).toBe(true);
  });

  test('registry: "ignore" does not auto-populate', async () => {
    vault.secret("IGNORED_SECRET", { description: "never passed, never auto-read" });

    const app = oke({
      name: "ignore-mode-app",
      registry: "ignore",
      startScheduler: false,
    });
    // Nothing requires the secret, so boot succeeds — but it must not have
    // silently picked up IGNORED_SECRET from the registry either way.
    await app.boot({ env: "test", unguardedHttp: "allow" });
    expect(app.bootResult?.vault?.contracts.has("IGNORED_SECRET")).toBeFalsy();
  });

  test("store.kv / store.index / clock() / gate.policy auto-drain — no explicit oke() arrays", async () => {
    resetBindings();
    store.kv("drafts", { description: "Compose drafts" });
    store.index("tasks", { description: "Task search" });
    clock("daily-digest", { cron: "0 8 * * *", every: "1d", timezone: "UTC" });
    const member = gate.policy("member", ({ auth }) => !!auth.verified);
    gate.scope("task:write");
    gate.rate({ max: 60, per: "1m", keyBy: "user" });

    const ping = flow("auto.ping", {
      do: () => ({ ok: true as const }),
    });
    on(http.get("/auto-ping").gate(member), ping);

    const app = oke({
      name: "auto-kv-clock-gate",
      autoBoot: false,
      startScheduler: false,
    });

    expect(app.$options.stores?.some((s) => s.ref === "kv:drafts")).toBe(true);
    expect(app.$options.stores?.some((s) => s.ref === "index:tasks")).toBe(true);
    expect(app.$options.clocks?.some((c) => c.name === "daily-digest")).toBe(true);
    expect(app.$options.gate?.policies?.some((g) => "name" in g && g.name === "member")).toBe(true);
    expect(app.$options.gate?.policies?.some((g) => "name" in g && g.name === "task:write")).toBe(
      true,
    );

    await app.boot({ env: "test" });
    expect(app.bootResult?.store?.declarations.has("kv:drafts")).toBe(true);
    expect(app.bootResult?.store?.declarations.has("index:tasks")).toBe(true);
    expect(app.bootResult?.clock?.declarations.has("daily-digest")).toBe(true);
    expect(app.bootResult?.gate?.gates.has("member")).toBe(true);
    expect(app.bootResult?.gate?.gates.has("task:write")).toBe(true);
  });

  test('registry: "consume" (default) drains stores/secrets/signals/channel.templates — a later app does not inherit them', async () => {
    store.sql("leak-app", { schema: appSchema });
    vault.secret("LEAK_SECRET", { dev: "dev-leak" });
    signal.once("leak-signal");
    channel.email().template("leak-template");

    const appA = oke({
      name: "leak-app-a",
      autoBoot: false,
      vault: { allowDevFallbacks: true },
      startScheduler: false,
    });
    await appA.boot({ env: "test", unguardedHttp: "allow" });
    expect(appA.bootResult?.store?.declarations.has("sql:leak-app")).toBe(true);
    expect(appA.bootResult?.vault?.contracts.has("LEAK_SECRET")).toBe(true);

    // Second app, constructed after the first drained the registry.
    const appB = oke({
      name: "leak-app-b",
      autoBoot: false,
      startScheduler: false,
    });
    await appB.boot({ env: "test", unguardedHttp: "allow" });
    // Nothing was passed and nothing was left in the registry (App A drained
    // it) — App B needed store/vault/signal not at all, so no runtime was
    // built for them. Channel boots unconditionally regardless of registry
    // content (pre-existing, unrelated to this feature — `resolveElementNeeds`
    // gates channel on object *presence*, not template count) — assert its
    // template map, not runtime absence.
    expect(appB.bootResult?.store).toBeUndefined();
    expect(appB.bootResult?.vault).toBeUndefined();
    expect(appB.bootResult?.signal).toBeUndefined();
    expect(appB.bootResult?.channel?.templates.has("leak-template") ?? false).toBe(false);
  });

  test("ai.model / .prompt auto-drain into oke options (no explicit oke({ ai }))", async () => {
    const { ai } = await import("../elements/ai/declare.ts");
    const { mockAiDriver } = await import("../drivers/ai-mock.ts");
    const { createAiRuntime } = await import("../elements/ai/runtime.ts");

    const smart = ai.model("smart", { provider: "mock" });
    const summarizeNote = smart.prompt("summarize-note", {
      version: 1,
    });
    ai.mcpServer("github", {
      url: "https://mcp.example/github",
      tools: ["create_issue"],
    });

    const ping = flow("ai.ping", {
      effects: { asks: ["summarize-note"] },
      do: async (_input, fx) => fx.ask("summarize-note", { title: "t", body: "b" }),
    });
    on(http.post("/ai-ping"), ping);

    const app = oke({
      name: "ai-auto-registry",
      autoBoot: false,
      startScheduler: false,
      gate: { unguardedHttp: "allow" },
    });

    expect(app.$options.ai?.models?.some((m) => m.name === "smart")).toBe(true);
    expect(app.$options.ai?.prompts?.some((p) => p.name === "summarize-note")).toBe(true);
    expect(app.$options.ai?.mcpServers?.some((s) => s.name === "github")).toBe(true);

    const runtime = createAiRuntime({
      models: [smart],
      prompts: [summarizeNote],
      defaultDriver: {
        id: "mock",
        open: () =>
          mockAiDriver.open({
            mockResponses: { "*": { summary: "one-line summary" } },
          }),
      },
    });
    await app.boot({
      env: "test",
      unguardedHttp: "allow",
      elements: { ai: runtime },
    });

    const res = await app.fetch(
      new Request("http://127.0.0.1/ai-ping", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { summary: string } };
    expect(json.data.summary).toBe("one-line summary");
  });

  test("channel.template({ catalog }) drains into oke() without channel.catalog bag", () => {
    resetBindings();
    resetChannelTemplates();
    const mail = channel.email({ from: "Drain <drain@localhost>" });
    mail.template("welcome-drain", {
      locales: ["en"],
      catalog: {
        en: { subject: "Hi {{name}}", text: "Hello {{name}}" },
      },
    });
    const sms = channel.sms();
    sms.template("ops.drain", {
      catalog: { en: { text: "Disk {{pct}}%" } },
    });

    const app = oke({
      name: "catalog-drain",
      autoBoot: false,
      startScheduler: false,
    });

    expect(app.$options.channel?.catalog?.["welcome-drain"]?.en?.subject).toBe("Hi {{name}}");
    expect(app.$options.channel?.catalog?.["ops.drain"]?.en?.text).toBe("Disk {{pct}}%");
  });
});
