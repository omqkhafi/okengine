/** What a browser and an authenticator app would send, for the sign-in tests. */

import { b64urlEncode, buildAuthenticatorData, signWebAuthnAssertion } from "./passkey-webauthn.ts";

export async function generatePasskeyKeypair(): Promise<{
  privateKey: CryptoKey;
  publicKeyB64: string;
}> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  return { privateKey: pair.privateKey, publicKeyB64: b64urlEncode(spki) };
}

export async function buildCeremony(opts: {
  type: "webauthn.create" | "webauthn.get";
  challenge: string;
  origin: string;
  rpId: string;
  privateKey: CryptoKey;
  signCount: number;
  /** Authenticator flags (default UP|UV = 0x05). */
  flags?: number;
}): Promise<{
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}> {
  const clientData = new TextEncoder().encode(
    JSON.stringify({
      type: opts.type,
      challenge: opts.challenge,
      origin: opts.origin,
    }),
  );
  const authData = await buildAuthenticatorData(opts.rpId, opts.signCount, opts.flags ?? 0x05);
  const sig = await signWebAuthnAssertion(opts.privateKey, authData, clientData);
  return {
    clientDataJSON: b64urlEncode(clientData),
    authenticatorData: b64urlEncode(authData),
    signature: b64urlEncode(sig),
  };
}

export async function generateTotpForTest(secretBase32: string, nowSec: number): Promise<string> {
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = secretBase32.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const key: number[] = [];
  for (const ch of cleaned) {
    const idx = B32.indexOf(ch);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const keyBytes = new Uint8Array(key);
  const counter = Math.floor(nowSec / 30);
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 0xff;
    c = Math.floor(c / 256);
  }
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes.buffer.slice(
      keyBytes.byteOffset,
      keyBytes.byteOffset + keyBytes.byteLength,
    ) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, msg));
  const offset = sig[sig.length - 1]! & 0x0f;
  const bin =
    ((sig[offset]! & 0x7f) << 24) |
    ((sig[offset + 1]! & 0xff) << 16) |
    ((sig[offset + 2]! & 0xff) << 8) |
    (sig[offset + 3]! & 0xff);
  return (bin % 1_000_000).toString().padStart(6, "0");
}
