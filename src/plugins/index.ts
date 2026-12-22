/**
 * Official plugins — first-party extensions built entirely on the public
 * plugin API (`okengine/plugins`). Import what you need; attach with
 * `.plug()`.
 */

export { anonymous, type AnonymousPluginOptions } from "./anonymous.ts";
export { compression, type CompressionOptions } from "./compression.ts";
export {
  configSource,
  isConfigSource,
  resolvePluginOptions,
  type ConfigSource,
  type ConfigSourceDb,
  type ConfigSourceOptions,
} from "./config-source.ts";
export { cors, type CorsOptions } from "./cors.ts";
export { csrf, type CsrfOptions } from "./csrf.ts";
export { ipAllowlist, type IpAllowlistOptions } from "./ip-allowlist.ts";
export {
  magicLink,
  magicLinkCatalog,
  magicLinkTemplate,
  type MagicLinkOptions,
} from "./magic-link.ts";
export { maintenanceMode, type MaintenanceModeOptions } from "./maintenance-mode.ts";
export { mena, menaChannels, type MenaChannelOptions } from "./mena.ts";
export {
  createPhoneStore,
  otp,
  otpCatalog,
  otpEmailTemplate,
  otpSmsTemplate,
  otpWhatsappTemplate,
  type OtpAppModeOptions,
  type OtpOptions,
  type OtpProviderModeOptions,
  type PhoneStore,
} from "./otp.ts";
export {
  createPasskeyStore,
  passkey,
  type PasskeyCredential,
  type PasskeyOptions,
  type PasskeyStore,
} from "./passkey.ts";
export { oauth, type OAuthOptions } from "./oauth.ts";
export {
  mcpOauth,
  mcpOauthConsentFlows,
  type McpOauthOptions,
  type McpOauthPlugin,
} from "./mcp-oauth.ts";
export {
  b64urlDecode,
  b64urlEncode,
  buildAuthenticatorData,
  signWebAuthnAssertion,
  verifyWebAuthnCeremony,
  type WebAuthnVerifyOptions,
} from "./passkey-webauthn.ts";
export {
  defaultCspDirectives,
  headers,
  type CspOptions,
  type HeadersOptions,
  type HstsOptions,
} from "./headers.ts";
export {
  createTwoFactorStore,
  twoFactor,
  verifyTotp,
  type TwoFactorOptions,
  type TwoFactorRow,
  type TwoFactorStore,
} from "./two-factor.ts";
export type { TwoFactorMethod } from "../auth/two-factor-challenge.ts";
export {
  assertUsernamePolicy,
  createUsernameStore,
  DEFAULT_RESERVED_USERNAMES,
  DEFAULT_USERNAME_ALLOWED_CHARS,
  DEFAULT_USERNAME_MAX_LENGTH,
  DEFAULT_USERNAME_MIN_LENGTH,
  resolveUsernamePolicy,
  username,
  UsernamePolicyError,
  type ResolvedUsernamePolicy,
  type UsernamePluginOptions,
  type UsernamePolicyOptions,
  type UsernameRow,
  type UsernameStore,
} from "./username.ts";
