/**
 * The issuer's signing keys: one active key, shared by every instance through
 * the store, its private half sealed with a key derived from the auth secret.
 */

import { sealSigningKey, unsealSigningKey } from "../otp-seal.ts";
import { generateSigningKey, importSigningKey, OAUTH_ACCESS_TTL_MS } from "./crypto.ts";
import type { AsStore } from "./store.ts";

/** How long a replaced key stays published: past the last token it signed. */
const RETIRED_KEY_TTL_MS = OAUTH_ACCESS_TTL_MS + 60_000;

/** A key to sign with. */
export interface ActiveSigningKey {
  readonly kid: string;
  readonly privateKey: CryptoKey;
}

/** Options for {@link createKeyring}. */
export interface KeyringOptions {
  readonly grants: AsStore;
  readonly issuer: string;
  /** Read on each use: boot may bind the secret after the server is made. */
  readonly secret: () => string;
  readonly now: () => number;
}

/** The issuer's keys. */
export interface Keyring {
  /** The key to sign with, made if the issuer has none it can open. */
  signing(): Promise<ActiveSigningKey>;
  /** The public key set, with the active key in it. */
  jwks(): Promise<{ readonly keys: ReadonlyArray<Record<string, string>> }>;
}

/**
 * Create the keyring of one issuer.
 *
 * @param options - Store, issuer, secret and clock
 */
export function createKeyring(options: KeyringOptions): Keyring {
  const { grants, issuer, now } = options;
  let opened: { readonly id: string; readonly key: ActiveSigningKey } | undefined;

  async function signing(): Promise<ActiveSigningKey> {
    // Make, read back, and once more after retiring a key another secret sealed.
    for (let attempt = 0; attempt < 5; attempt++) {
      const held = await grants.activeKey(issuer);
      const secret = options.secret();
      if (held === undefined) {
        const made = await generateSigningKey();
        await grants.addKey({
          kid: made.kid,
          issuer,
          publicJwk: made.publicJwk,
          privateKey: await sealSigningKey(secret, JSON.stringify(made.privateJwk)),
          createdAt: now(),
          expiresAt: null,
        });
        continue;
      }
      const id = `${held.kid} ${secret}`;
      if (opened?.id === id) return opened.key;
      let jwk: Record<string, string>;
      try {
        jwk = JSON.parse(await unsealSigningKey(secret, held.privateKey)) as Record<string, string>;
      } catch {
        console.warn("oke mcpOauth: the auth secret changed; making a new signing key");
        await grants.retireKey(held.kid, now() + RETIRED_KEY_TTL_MS);
        continue;
      }
      const key = { kid: held.kid, privateKey: await importSigningKey(jwk) };
      opened = { id, key };
      return key;
    }
    throw new Error("oke mcpOauth: no signing key could be made");
  }

  return {
    signing,
    async jwks() {
      await signing();
      const keys = await grants.publishedKeys(issuer, now());
      return { keys: keys.map((k) => ({ ...k.publicJwk, kid: k.kid, alg: "ES256" })) };
    },
  };
}
