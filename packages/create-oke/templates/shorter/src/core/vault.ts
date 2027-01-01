/**
 * App vault contracts — secrets and cleartext config.
 *
 * Every contract here must have a value when production boots, so declare only
 * what production reads: a development-only value (Mailpit's UI, the admin SQL
 * URL `oke dev` writes) does not belong. Values resolve through the driver chain
 * (built-in store → process.env → `.env.local` → `dev:` / `vault.fromDocker`).
 */

import { vault } from "okengine";

// --- Secrets (fingerprinted) -------------------------------------------------

/** Console operator secret. */
export const okeConsoleSecret = vault.secret("OKE_CONSOLE_SECRET", {
  description: "Console operator secret",
  rotate: "90d",
  dev: "oke-dev-shorter-console",
});

/** Postgres URL of the runtime role (compose / PgDog may rewrite this). */
export const databaseUrl = vault.secret("DATABASE_URL", {
  description: "Postgres URL",
  rotate: "never",
  dev: vault.fromDocker("store.sql"),
});

/** SMTP URL — Mailpit under `oke dev`, your provider in production. */
export const smtpUrl = vault.secret("SMTP_URL", {
  description: "SMTP URL",
  rotate: "never",
  dev: vault.fromDocker("channel.email"),
});

/** Redis URL — the redirect cache and the signals. */
export const redisUrl = vault.secret("REDIS_URL", {
  description: "Redis URL",
  rotate: "never",
  dev: vault.fromDocker("store.kv"),
});

// --- Config (shown in the clear) ---------------------------------------------

/** Public API origin — the host of every short URL. */
export const publicApiUrl = vault.config("PUBLIC_API_URL", {
  description: "Public API origin",
  dev: "http://127.0.0.1:6530",
});

/**
 * Full contract list for `oke({ secrets })`.
 *
 * `vault.secret` auto-registers; `vault.config` does not — pass this array so
 * configs resolve in boot / Console the same way secrets do.
 */
export const APP_VAULT = [okeConsoleSecret, databaseUrl, smtpUrl, redisUrl, publicApiUrl] as const;
