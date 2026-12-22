/**
 * Vault values for `createTestApp`. The `vault.fromDocker` contracts have no value
 * without `oke dev`'s Compose stack; nothing connects to these (test drivers are
 * in-process).
 */
export const TEST_SECRETS = {
  OPENROUTER_API_KEY: "sk-or-v1-test",
  OKE_CHANNEL_EMAIL_URL: "smtp://127.0.0.1:1025",
  SMTP_URL: "smtp://127.0.0.1:1025",
  OKE_STORE_FILES_URL: "http://127.0.0.1:9000",
  OKE_STORE_KV_URL: "redis://127.0.0.1:6379",
  REDIS_URL: "redis://127.0.0.1:6379",
};
