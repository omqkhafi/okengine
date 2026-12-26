/**
 * Boot-implemented driver choices offered by the create-oke customize wizard.
 *
 * Never lists ids that fail loud at boot (signal postgres/nats,
 * ai bedrock/vertex). Clock + journal `postgres` are real (SKIP LOCKED
 * CronStore / durable-run journal).
 *
 * Docker-first: `dev`/`prod` share compose-backed protocols; `test` uses
 * PGLite for SQL and memory drivers elsewhere. SQLite is not offered.
 */

import type { CreateDefaults, CreateProfile, EnvDriverPins } from "./create-defaults.ts";
import type { TemplateId } from "./templates.ts";

/** One selectable driver option. */
export type DriverChoice = {
  readonly value: string;
  readonly label: string;
};

/** Template `dev`/`prod` pins (Docker Compose runtime). */
export const TEMPLATE_DEV = {
  sql: "postgres",
  kv: "redis",
  files: "s3",
  signal: "redis",
  clock: "postgres",
  /** Built-in encrypted-at-rest store — SQL-backed, so no extra container. */
  vault: "vault",
  email: "smtp",
} as const;

/** Test-column defaults (PGLite for SQL — not a customize choice). */
export const TEMPLATE_TEST = {
  sql: "pglite",
  kv: "memory",
  files: "memory",
  signal: "memory",
  clock: "frozen",
  vault: "memory",
  email: "console",
} as const;

/** @deprecated Use {@link TEMPLATE_DEV}. */
export const TEMPLATE_DOCKER_PROD = TEMPLATE_DEV;

export const SQL_CHOICES: readonly DriverChoice[] = [
  { value: "postgres", label: "postgres" },
  { value: "memory", label: "memory" },
];

export const KV_CHOICES: readonly DriverChoice[] = [
  { value: "memory", label: "memory" },
  { value: "redis", label: "redis" },
  /** Counts and keys in the app's database — needs a `postgres` store.sql. */
  { value: "postgres", label: "postgres" },
];

/**
 * KV choices the chosen SQL driver can serve: `postgres` KV runs on it.
 *
 * @param sql - Chosen `store.sql` dev/prod driver
 */
export function kvChoicesFor(sql: string): readonly DriverChoice[] {
  return KV_CHOICES.filter((choice) => choice.value !== "postgres" || sql === "postgres");
}

export const FILES_CHOICES: readonly DriverChoice[] = [
  { value: "fs", label: "fs" },
  { value: "s3", label: "s3" },
  { value: "memory", label: "memory" },
];

export const INDEX_CHOICES: readonly DriverChoice[] = [
  { value: "none", label: "none" },
  { value: "memory", label: "memory" },
  { value: "pgvector", label: "pgvector" },
  { value: "meilisearch", label: "meilisearch" },
];

export const SIGNAL_CHOICES: readonly DriverChoice[] = [
  { value: "memory", label: "memory" },
  { value: "redis", label: "redis" },
];

export const CLOCK_CHOICES: readonly DriverChoice[] = [
  { value: "memory", label: "memory" },
  { value: "file", label: "file" },
  { value: "postgres", label: "postgres" },
  { value: "frozen", label: "frozen" },
];

export const JOURNAL_CHOICES: readonly DriverChoice[] = [
  { value: "memory", label: "memory" },
  { value: "file", label: "file" },
  { value: "postgres", label: "postgres" },
];

/**
 * Vault backends. `vault` is okengine's own encrypted-at-rest store: it lives
 * in the app's Postgres, so it needs no extra container, and it is the only
 * backend with `oke vault init` / `seal` / `audit`. `managed` reads from a
 * provider secret store (AWS, Azure, GCP, Doppler, 1Password).
 */
export const VAULT_CHOICES: readonly DriverChoice[] = [
  { value: "env", label: "env (dotenv layers only)" },
  { value: "vault", label: "vault (built-in, encrypted at rest — recommended)" },
  { value: "managed", label: "managed (KMS / provider secret store)" },
  { value: "memory", label: "memory (test)" },
];

/** Email driver ids for `drivers.channel.email` (SMS/WhatsApp/push are other mediums). */
export const EMAIL_CHOICES: readonly DriverChoice[] = [
  { value: "console", label: "console" },
  { value: "smtp", label: "smtp" },
  { value: "resend", label: "resend" },
  { value: "sndr", label: "sndr" },
  /** Protocol id is `taqnyat-mail`; menu label stays short in the email facet. */
  { value: "taqnyat-mail", label: "taqnyat" },
];

/** AI menu providers → protocol driver (kept for call-site compat). */
export const AI_PROVIDERS = [
  {
    value: "openrouter",
    label: "OpenRouter",
    driver: "openai-compatible",
    hint: "recommended · zero Docker · openrouter/free",
  },
  { value: "openai", label: "OpenAI", driver: "openai-compatible" },
  { value: "anthropic", label: "Anthropic", driver: "anthropic" },
  { value: "groq", label: "Groq", driver: "openai-compatible" },
  { value: "together", label: "Together AI", driver: "openai-compatible" },
  { value: "deepseek", label: "DeepSeek", driver: "openai-compatible" },
  { value: "mistral", label: "Mistral", driver: "openai-compatible" },
  { value: "xai", label: "xAI (Grok)", driver: "openai-compatible" },
  { value: "deepinfra", label: "DeepInfra", driver: "openai-compatible" },
  { value: "vercel", label: "Vercel AI Gateway", driver: "openai-compatible" },
  { value: "gemini", label: "Google Gemini", driver: "openai-compatible" },
  { value: "lmstudio", label: "LM Studio", driver: "openai-compatible" },
  { value: "custom", label: "Custom OpenAI Compatible", driver: "openai-compatible" },
  { value: "mock", label: "Mock (dev only)", driver: "mock" },
] as const;

export type AiProviderId = (typeof AI_PROVIDERS)[number]["value"];

/**
 * Build `{ dev, test, prod }` pins (prod mirrors dev).
 *
 * @param dev - Dev (Compose) driver
 * @param test - Test pin
 * @param prod - Prod pin (defaults to `dev`)
 */
export function pinsEnv(dev: string, test: string, prod: string = dev): EnvDriverPins {
  return { dev, test, prod };
}

/**
 * Docker-ready pins — `dev`/`prod` share the chosen driver; `test` is separate.
 *
 * @param dev - Dev/prod driver
 * @param test - Test pin
 */
export function pinsDockerReady(dev: string, test: string): EnvDriverPins {
  return pinsEnv(dev, test, dev);
}

/**
 * Default recommended create-defaults (matches template driver maps).
 *
 * @param profile - Always docker-ready (kept for call-site compat)
 * @param template - Starter id
 */
export function recommendedDefaults(
  profile: CreateProfile = "docker-ready",
  template: TemplateId = "blank",
): CreateDefaults {
  const store = {
    sql: pinsDockerReady(TEMPLATE_DEV.sql, TEMPLATE_TEST.sql),
    kv: pinsDockerReady(TEMPLATE_DEV.kv, TEMPLATE_TEST.kv),
    files: pinsDockerReady(TEMPLATE_DEV.files, TEMPLATE_TEST.files),
    index: null as EnvDriverPins | null,
  };
  return {
    version: 1,
    template,
    profile,
    drivers: {
      store,
      signal: pinsDockerReady(TEMPLATE_DEV.signal, TEMPLATE_TEST.signal),
      clock: pinsDockerReady(TEMPLATE_DEV.clock, TEMPLATE_TEST.clock),
      vault: pinsDockerReady(TEMPLATE_DEV.vault, TEMPLATE_TEST.vault),
      channel: {
        email: pinsDockerReady(TEMPLATE_DEV.email, TEMPLATE_TEST.email),
      },
      ai: null,
    },
    ai: { enabled: false, provider: null, driver: null },
    locales: [],
    pgdog: false,
    proxy: "none",
    updatedAt: new Date().toISOString(),
  };
}

/** Driver facet ids walked during customize (env columns only). */
export type CustomizeFacetId =
  | "sql"
  | "kv"
  | "files"
  | "index"
  | "signal"
  | "clock"
  | "vault"
  | "email";

/**
 * Facets shown for a template (AI is asked after the env pass).
 *
 * @param template - Starter id
 */
export function customizeFacetsFor(_template: TemplateId): readonly CustomizeFacetId[] {
  return ["sql"];
}

/**
 * Resolve protocol driver for an AI provider menu id.
 *
 * @param provider - Menu value
 */
export function aiDriverForProvider(provider: string): string {
  const hit = AI_PROVIDERS.find((p) => p.value === provider);
  return hit?.driver ?? "mock";
}

/** Default image pins keyed by role (blank / shorter templates). */
export const DEFAULT_IMAGES: Readonly<Record<string, string>> = {
  "store.sql": "postgres:18-alpine",
  pgdog: "ghcr.io/pgdogdev/pgdog:v0.1.59",
  "store.kv": "docker.dragonflydb.io/dragonflydb/dragonfly:v2.0.0",
  "store.files": "rustfs/rustfs:1.0.0",
  "channel.email": "axllent/mailpit:v1.31.2",
  "store.index": "getmeili/meilisearch:v1.54",
  proxy: "caddy:2-alpine",
};

/** Default `images.proxy` pins by wizard id (excluding `none`). */
export const PROXY_IMAGES: Readonly<Record<"caddy" | "traefik" | "nginx", string>> = {
  caddy: "caddy:2-alpine",
  traefik: "traefik:v3.7",
  nginx: "nginx:1.31-alpine",
};
