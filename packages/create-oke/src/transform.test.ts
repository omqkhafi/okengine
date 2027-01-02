/**
 * create-oke config transforms — images must stay role→image pins.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { toCreateDefaults } from "./create-defaults.ts";
import { pinsDockerReady, recommendedDefaults, VAULT_CHOICES } from "./drivers-catalog.ts";
import { resolveTemplateDir } from "./templates.ts";
import {
  applyCreateAnswers,
  extractImages,
  rewriteTemplateAppName,
  upsertAiDrivers,
} from "./transform.ts";
import type { EnvDriverPins } from "./create-defaults.ts";

describe("rewriteTemplateAppName", () => {
  test("rewrites oke name, welcome app, and seed name placeholders", () => {
    const src = `export const app = oke({ name: "app", secrets: APP_VAULT });
app: "notes",
defineSeed({ name: "notes" });
`;
    expect(rewriteTemplateAppName(src, "my-app"))
      .toBe(`export const app = oke({ name: "my-app", secrets: APP_VAULT });
app: "my-app",
defineSeed({ name: "my-app" });
`);
  });

  test("leaves unrelated literals alone", () => {
    const src = `const title = "notes";\nexport const x = 1;\n`;
    expect(rewriteTemplateAppName(src, "my-app")).toBe(src);
  });

  test("rewrites shorter placeholder app ids", () => {
    const src = `export const app = oke({ name: "shorter", secrets: APP_VAULT });
app: "shorter",
defineSeed({ name: "shorter" });
`;
    expect(rewriteTemplateAppName(src, "my-app"))
      .toBe(`export const app = oke({ name: "my-app", secrets: APP_VAULT });
app: "my-app",
defineSeed({ name: "my-app" });
`);
  });
});

function templateConfig(id: "blank" | "shorter" = "shorter"): string {
  return readFileSync(join(resolveTemplateDir(id), "oke.config.ts"), "utf8");
}

/** Evaluate `oke.config.ts` source via identity `defineConfig` (no okengine import). */
function evalConfig(source: string): {
  drivers?: {
    ai?: unknown;
    channel?: { ai?: unknown; email?: unknown };
  };
  images?: {
    store?: Record<string, string>;
    channel?: Record<string, string>;
    ai?: string;
  };
} {
  const body = source
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*/m, "")
    .replace(/export\s+default\s+/, "return ");
  const defineConfig = <T>(c: T): T => c;
  return new Function("defineConfig", body)(defineConfig) as ReturnType<typeof evalConfig>;
}

function defaultsWithIndex(indexDev: string) {
  return toCreateDefaults({
    template: "shorter",
    profile: "docker-ready",
    drivers: {
      store: {
        sql: pinsDockerReady("postgres", "pglite"),
        kv: pinsDockerReady("redis", "memory"),
        files: pinsDockerReady("s3", "memory"),
        index: pinsDockerReady(indexDev, "memory"),
      },
      signal: pinsDockerReady("redis", "memory"),
      clock: pinsDockerReady("postgres", "frozen"),
      vault: pinsDockerReady("vault", "memory"),
      channel: { email: pinsDockerReady("smtp", "console") },
      ai: null,
    },
    ai: { enabled: false, provider: null, driver: null },
    locales: [],
    pgdog: false,
    proxy: "none",
  });
}

describe("applyCreateAnswers images", () => {
  test("index: pgvector does not poison images with driver pins", () => {
    const next = applyCreateAnswers(templateConfig(), defaultsWithIndex("pgvector"));
    expect(next).toContain('dev: "pgvector"');
    expect(next).toMatch(/index:\s*\{\s*dev: "pgvector"/);
    // Role pins only — never env-column keys or bare driver ids as images.
    expect(next).not.toMatch(/images:\s*\{[^}]*\bdev:\s*"/s);
    expect(next).not.toMatch(/images:\s*\{[^}]*\btest:\s*"memory"/s);
    expect(next).not.toMatch(/images:\s*\{[^}]*:\s*"pgvector"/s);
    expect(next).toMatch(/images:\s*\{\s*store:\s*\{[^}]*\bsql: "postgres:18-alpine"/s);
  });

  test("index meilisearch pins store.index image without comment leakage", () => {
    const next = applyCreateAnswers(templateConfig(), defaultsWithIndex("meilisearch"));
    expect(next).toMatch(/images:\s*\{\s*store:\s*\{[^}]*\bindex: "getmeili\/meilisearch:v1.54"/s);
    expect(next).not.toMatch(/images:\s*\{[^}]*\btest:\s*"memory"/s);
  });
});

describe("vault backend defaults", () => {
  test("recommended defaults pick the built-in encrypted store", () => {
    const defaults = recommendedDefaults("docker-ready", "blank");
    expect(defaults.drivers.vault).toEqual({ dev: "vault", test: "memory", prod: "vault" });
  });

  test("the wizard offers env, vault, managed, and memory", () => {
    const values = VAULT_CHOICES.map((c) => c.value);
    expect(values).toEqual(["env", "vault", "managed", "memory"]);
    expect(VAULT_CHOICES.find((c) => c.value === "vault")?.label).toContain("recommended");
  });

  test("all templates pin only vault.dev (built-in) — other drivers use defaults", () => {
    for (const id of ["blank", "shorter"] as const) {
      const source = templateConfig(id);
      expect(source, id).toMatch(/vault:\s*\{\s*dev: "vault",?\s*\}/);
      expect(source, id).not.toMatch(/^\s*sql:\s*\{/m);
      expect(source, id).not.toMatch(/^\s*signal:\s*\{/m);
      expect(extractImages(source).vault, id).toBeUndefined();
    }
  });

  test("all templates document the master key in .env.example", () => {
    for (const id of ["blank", "shorter"] as const) {
      const env = readFileSync(join(resolveTemplateDir(id), ".env.example"), "utf8");
      expect(env, id).toContain("OKE_VAULT_MASTER_KEY");
      expect(env, id).toContain("oke vault init");
      expect(env, id).toContain(id === "shorter" ? "src/core/vault.ts" : "src/vault.ts");
    }
  });

  test("all templates declare stack vault.secret / vault.config contracts", () => {
    for (const id of ["blank", "shorter"] as const) {
      const vaultRel = id === "shorter" ? "src/core/vault.ts" : "src/vault.ts";
      const vault = readFileSync(join(resolveTemplateDir(id), vaultRel), "utf8");
      expect(vault, id).toContain('vault.secret("DATABASE_URL"');
      // Every contract is required when production boots: no development-only value.
      expect(vault, id).not.toMatch(
        /vault\.\w+\("(OKE_STORE_SQL_URL|MAILPIT_UI_URL|MAINTENANCE_MODE)"/,
      );
      expect(vault, id).toContain("vault.fromDocker");
      const app = readFileSync(join(resolveTemplateDir(id), "src/app.ts"), "utf8");
      expect(vault, id).not.toContain("APP_WEBHOOK_SECRET");
      expect(vault, id).toContain("export const APP_VAULT");
      expect(app, id).toContain("secrets: APP_VAULT");
    }
    // Shorter builds its short URLs on the public origin; blank reads none.
    const shorter = readFileSync(join(resolveTemplateDir("shorter"), "src/core/vault.ts"), "utf8");
    expect(shorter).toContain('vault.config("PUBLIC_API_URL"');
    expect(shorter).toContain('dev: "http://127.0.0.1:6530"');
  });

  test("managed vault does not pin a compose image", () => {
    const next = applyCreateAnswers(
      templateConfig("blank"),
      toCreateDefaults({
        template: "blank",
        profile: "docker-ready",
        drivers: {
          store: {
            sql: pinsDockerReady("postgres", "pglite"),
            kv: pinsDockerReady("redis", "memory"),
            files: pinsDockerReady("s3", "memory"),
            index: null,
          },
          signal: pinsDockerReady("redis", "memory"),
          clock: pinsDockerReady("postgres", "frozen"),
          vault: pinsDockerReady("managed", "memory"),
          channel: { email: pinsDockerReady("smtp", "console") },
          ai: null,
        },
        ai: { enabled: false, provider: null, driver: null },
        locales: [],
        pgdog: false,
        proxy: "none",
      }),
    );
    expect(next).toMatch(/vault:\s*\{\s*dev: "managed"/);
    expect(extractImages(next).vault).toBeUndefined();
  });
});

describe("upsertAiDrivers", () => {
  const localAiPins: EnvDriverPins = {
    dev: "openai-compatible",
    test: "mock",
    prod: "openai-compatible",
  };

  test("inserts drivers.ai inside drivers (not images / channel)", () => {
    const next = upsertAiDrivers(templateConfig("shorter"), localAiPins);
    const config = evalConfig(next);
    expect(config.drivers?.ai).toEqual(localAiPins);
    expect(config.drivers?.channel?.ai).toBeUndefined();
    // Sparse templates omit drivers.channel — images.channel stays a string pin.
    expect(config.images?.channel?.email).toBe("axllent/mailpit:v1.31.2");
    expect(config.images?.ai).toBeUndefined();
  });

  test("applyCreateAnswers with ai pins keeps top-level drivers.ai", () => {
    const aiPins = pinsDockerReady("openai-compatible", "mock");
    for (const id of ["blank", "shorter"] as const) {
      const next = applyCreateAnswers(
        templateConfig(id),
        toCreateDefaults({
          template: "shorter",
          profile: "docker-ready",
          drivers: {
            store: {
              sql: pinsDockerReady("postgres", "pglite"),
              kv: pinsDockerReady("redis", "memory"),
              files: pinsDockerReady("s3", "memory"),
              index: null,
            },
            signal: pinsDockerReady("redis", "memory"),
            clock: pinsDockerReady("postgres", "frozen"),
            vault: pinsDockerReady("vault", "memory"),
            channel: { email: pinsDockerReady("smtp", "console") },
            ai: aiPins,
          },
          ai: { enabled: true, provider: "openrouter", driver: "openai-compatible" },
          locales: [],
          pgdog: false,
          proxy: "none",
        }),
      );
      const config = evalConfig(next);
      expect(config.drivers?.ai, id).toEqual({
        dev: "openai-compatible",
        test: "mock",
        prod: "openai-compatible",
      });
      expect(config.drivers?.channel?.ai, id).toBeUndefined();
      expect(config.images?.ai, id).toBeUndefined();
    }
  });

  test("applyCreateAnswers with OpenRouter does not pin images.ai", () => {
    const cloudPins = pinsDockerReady("openai-compatible", "mock");
    const next = applyCreateAnswers(
      templateConfig("shorter"),
      toCreateDefaults({
        template: "shorter",
        profile: "docker-ready",
        drivers: {
          store: {
            sql: pinsDockerReady("postgres", "pglite"),
            kv: pinsDockerReady("redis", "memory"),
            files: pinsDockerReady("s3", "memory"),
            index: null,
          },
          signal: pinsDockerReady("redis", "memory"),
          clock: pinsDockerReady("postgres", "frozen"),
          vault: pinsDockerReady("vault", "memory"),
          channel: { email: pinsDockerReady("smtp", "console") },
          ai: cloudPins,
        },
        ai: {
          enabled: true,
          provider: "openrouter",
          driver: "openai-compatible",
          chatModel: "openrouter/free",
          apiKeyEnv: "OPENROUTER_API_KEY",
        },
        locales: [],
        pgdog: false,
        proxy: "none",
      }),
    );
    const config = evalConfig(next);
    expect(config.drivers?.ai).toEqual({
      dev: "openai-compatible",
      test: "mock",
      prod: "openai-compatible",
    });
    expect(config.images?.ai).toBeUndefined();
    expect(extractImages(next).ai).toBeUndefined();
  });
});
