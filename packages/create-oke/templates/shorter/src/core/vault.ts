/**
 * App vault contracts — secrets and cleartext config.
 *
 * Values resolve through the driver chain (built-in store → process.env →
 * `.env.local` → `dev:` / `vault.fromDocker`). Declare every stack / app name
 * here so Console Vault lists it; put values in `.env.local`, `oke vault set`,
 * or leave the local fallback for Docker-first `oke dev`.
 */

import { vault } from "okengine";

// --- Secrets (fingerprinted) -------------------------------------------------

/** Console operator secret. */
export const okeConsoleSecret = vault.secret("OKE_CONSOLE_SECRET", {
  description: "Console operator secret",
  rotate: "90d",
  dev: "oke-dev-shorter-console",
});

/** Mailpit SMTP URL. */
export const channelEmailUrl = vault.secret("OKE_CHANNEL_EMAIL_URL", {
  description: "Mailpit SMTP URL",
  rotate: "never",
  dev: vault.fromDocker("channel.email"),
});

/** SMTP alias. */
export const smtpUrl = vault.secret("SMTP_URL", {
  description: "SMTP URL",
  rotate: "never",
  dev: vault.fromDocker("channel.email"),
});

/** Object storage URL. */
export const storeFilesUrl = vault.secret("OKE_STORE_FILES_URL", {
  description: "Object storage URL",
  rotate: "never",
  dev: vault.fromDocker("store.files"),
});

// Delete `storeKvUrl` and `redisUrl` (here and in `APP_VAULT`) when neither
// `store.kv` nor `signal` uses `redis`: without Redis they stop the boot.

/** Redis URL. */
export const storeKvUrl = vault.secret("OKE_STORE_KV_URL", {
  description: "Redis URL",
  rotate: "never",
  dev: vault.fromDocker("store.kv"),
});

/** Redis alias. */
export const redisUrl = vault.secret("REDIS_URL", {
  description: "Redis URL",
  rotate: "never",
  dev: vault.fromDocker("store.kv"),
});

/** Direct Postgres URL. */
export const storeSqlUrl = vault.secret("OKE_STORE_SQL_URL", {
  description: "Direct Postgres URL",
  rotate: "never",
  dev: vault.fromDocker("store.sql"),
});

/** Postgres URL (compose / PgDog may rewrite this). */
export const databaseUrl = vault.secret("DATABASE_URL", {
  description: "Postgres URL",
  rotate: "never",
  dev: vault.fromDocker("store.sql"),
});

// --- Config (shown in the clear) ---------------------------------------------

/** App listen origin. */
export const okeAppUrl = vault.config("OKE_APP_URL", {
  description: "App listen origin",
  dev: "http://127.0.0.1:6530",
});

/** Public API origin. */
export const publicApiUrl = vault.config("PUBLIC_API_URL", {
  description: "Public API origin",
  dev: "http://127.0.0.1:6530",
});

/** Mailpit UI origin. */
export const mailpitUiUrl = vault.config("MAILPIT_UI_URL", {
  description: "Mailpit UI origin",
  dev: "http://127.0.0.1:8025",
});

/** Maintenance flag (`1` / `0`). */
export const maintenanceMode = vault.config("MAINTENANCE_MODE", {
  description: "Maintenance mode flag",
  dev: "0",
});

/**
 * Full contract list for `oke({ secrets })`.
 *
 * `vault.secret` auto-registers; `vault.config` does not — pass this array so
 * configs resolve in boot / Console the same way secrets do.
 */
export const APP_VAULT = [
  okeConsoleSecret,
  channelEmailUrl,
  smtpUrl,
  storeFilesUrl,
  storeKvUrl,
  redisUrl,
  storeSqlUrl,
  databaseUrl,
  okeAppUrl,
  publicApiUrl,
  mailpitUiUrl,
  maintenanceMode,
] as const;
