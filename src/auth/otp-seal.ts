/**
 * Domain-separated sealed OTP copy for Tier-2 redelivery.
 *
 * AES-GCM key is **never** the raw auth secret. It is derived via
 * HKDF-SHA-256 with info `oke-otp-seal-v1` so session HMAC material stays
 * cryptographically isolated from seal encryption.
 */

/** HKDF `info` — versioned; bump when the seal format changes. */
export const OTP_SEAL_HKDF_INFO = "oke-otp-seal-v1";

/** HKDF `info` of the sealed TOTP secret: a different key from the OTP one. */
export const TOTP_SEAL_HKDF_INFO = "oke-totp-seal-v1";

/** HKDF `info` of a sealed OAuth signing key: a different key again. */
export const OAUTH_KEY_SEAL_HKDF_INFO = "oke-oauth-signing-key-seal-v1";

const EMPTY_SALT = new Uint8Array(0);

/**
 * Derive the AES-256-GCM key for OTP sealing from the method secret.
 *
 * @param secret - Root auth secret (`resolveMethodSecret`)
 */
export async function deriveOtpSealKey(secret: string): Promise<CryptoKey> {
  return deriveSealKey(secret, OTP_SEAL_HKDF_INFO);
}

async function deriveSealKey(secret: string, info: string): Promise<CryptoKey> {
  const ikm = new TextEncoder().encode(secret);
  const baseKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: EMPTY_SALT,
      info: new TextEncoder().encode(info),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Seal a plaintext OTP for later redelivery (base64 `IV || ciphertext+tag`).
 *
 * @param secret - Root auth secret
 * @param otp - Raw OTP digits
 */
export async function sealOtp(secret: string, otp: string): Promise<string> {
  return seal(secret, OTP_SEAL_HKDF_INFO, otp);
}

/**
 * Seal a TOTP secret for `oke_two_factor`.
 *
 * @param secret - Root auth secret
 * @param totpSecret - Base32 secret
 */
export async function sealTotpSecret(secret: string, totpSecret: string): Promise<string> {
  return seal(secret, TOTP_SEAL_HKDF_INFO, totpSecret);
}

/**
 * Seal an Authorization Server's private signing key for `oke_oauth_signing_keys`.
 *
 * @param secret - Root auth secret
 * @param jwk - Private JWK as JSON
 */
export async function sealSigningKey(secret: string, jwk: string): Promise<string> {
  return seal(secret, OAUTH_KEY_SEAL_HKDF_INFO, jwk);
}

/**
 * Unseal a key sealed by {@link sealSigningKey}.
 *
 * @param secret - Root auth secret
 * @param blob - Base64 sealed blob
 * @throws when another secret sealed it
 */
export async function unsealSigningKey(secret: string, blob: string): Promise<string> {
  return unseal(secret, OAUTH_KEY_SEAL_HKDF_INFO, blob);
}

async function seal(secret: string, info: string, plaintext: string): Promise<string> {
  const key = await deriveSealKey(secret, info);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  const packed = new Uint8Array(iv.length + cipher.byteLength);
  packed.set(iv, 0);
  packed.set(new Uint8Array(cipher), iv.length);
  return Buffer.from(packed).toString("base64");
}

/**
 * Unseal a previously sealed OTP. Call only at the deliberate delivery boundary.
 *
 * @param secret - Root auth secret
 * @param blob - Base64 sealed blob from {@link sealOtp}
 */
export async function unsealOtp(secret: string, blob: string): Promise<string> {
  return unseal(secret, OTP_SEAL_HKDF_INFO, blob);
}

/**
 * Unseal a TOTP secret sealed by {@link sealTotpSecret}.
 *
 * @param secret - Root auth secret
 * @param blob - Base64 sealed blob
 */
export async function unsealTotpSecret(secret: string, blob: string): Promise<string> {
  return unseal(secret, TOTP_SEAL_HKDF_INFO, blob);
}

async function unseal(secret: string, info: string, blob: string): Promise<string> {
  const key = await deriveSealKey(secret, info);
  const packed = Buffer.from(blob, "base64");
  if (packed.byteLength < 13) {
    throw new Error("otp-seal: malformed sealed blob");
  }
  const iv = packed.subarray(0, 12);
  const data = packed.subarray(12);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: new Uint8Array(iv) },
    key,
    toArrayBuffer(data),
  );
  return new TextDecoder().decode(plain);
}

/** Copy into a real ArrayBuffer for Web Crypto BufferSource typing. */
function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}
