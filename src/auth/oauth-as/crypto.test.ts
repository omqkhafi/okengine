/**
 * Smoke tests for the AS crypto layer — ES256 sign/verify, DPoP mint/verify,
 * thumbprints. These exercise the WebCrypto paths end to end.
 */

import { describe, expect, test } from "bun:test";
import {
  createDpopSigner,
  decodeDpopProof,
  generateSigningKey,
  importSigningKey,
  jwkThumbprint,
  signAccessToken,
  verifyDpopProof,
  verifySignedJwt,
  type OAuthAccessClaims,
} from "./crypto.ts";

const T0 = 1_700_000_000_000;

/** A key to sign with, and the lookup a verifier does by `kid`. */
async function keyPair() {
  const made = await generateSigningKey();
  return {
    key: { kid: made.kid, privateKey: await importSigningKey(made.privateJwk) },
    lookup: async (kid: string) => (kid === made.kid ? made.publicJwk : undefined),
  };
}

/** A DPoP proof with a header of the caller's choosing. */
async function proofWith(header: Record<string, unknown>): Promise<string> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = `${part({ jwk, ...header })}.${part({
    htm: "GET",
    htu: "https://as.example.com/x",
    iat: T0 / 1000,
    jti: "p",
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    pair.privateKey,
    new TextEncoder().encode(data),
  );
  return `${data}.${Buffer.from(signature).toString("base64url")}`;
}

describe("oauth-as crypto", () => {
  test("sign + verify ES256 access token roundtrip", async () => {
    const { key, lookup } = await keyPair();
    const claims: OAuthAccessClaims = {
      iss: "https://as.example.com",
      sub: "user-1",
      client_id: "https://app.example.com/cimd.json",
      aud: "https://mcp.example.com/mcp",
      scope: "mcp:tools",
      iat: Math.floor(T0 / 1000),
      exp: Math.floor(T0 / 1000) + 600,
      jti: "jti-1",
      cnf: { jkt: "thumb" },
    };
    const token = await signAccessToken(key, claims);
    const decoded = await verifySignedJwt<OAuthAccessClaims>(lookup, token);
    expect(decoded.sub).toBe("user-1");
    expect(decoded.aud).toBe("https://mcp.example.com/mcp");
    expect(decoded.cnf?.jkt).toBe("thumb");
  });

  test("tampered payload is rejected", async () => {
    const { key, lookup } = await keyPair();
    const token = await signAccessToken(key, {
      iss: "iss",
      sub: "s",
      client_id: "c",
      aud: "a",
      scope: "x",
      iat: 1,
      exp: 2,
      jti: "j",
    });
    const parts = token.split(".");
    const forged = `${parts[0]}.${btoa(JSON.stringify({ evil: true }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")}.${parts[2]}`;
    await expect(verifySignedJwt(lookup, forged)).rejects.toThrow("signature");
  });

  test("DPoP proof verifies and binds htm/htu/ath", async () => {
    const signer = await createDpopSigner();
    const accessToken = "some-access-token";
    const proof = await signer.prove({
      htm: "POST",
      htu: "https://as.example.com/oauth/token?x=1#frag",
      now: T0,
      accessToken,
    });
    const { header } = decodeDpopProof(proof);
    const jktFromHeader = await jwkThumbprint(header.jwk ?? {});
    const jwk = await verifyDpopProof(proof, {
      htm: "POST",
      htu: "https://as.example.com/oauth/token",
      now: T0,
      accessToken,
    });
    expect(await jwkThumbprint(jwk)).toBe(jktFromHeader);
    // Wrong method rejected.
    await expect(
      verifyDpopProof(proof, { htm: "GET", htu: "https://as.example.com/oauth/token", now: T0 }),
    ).rejects.toThrow(/htm/);
    // Stale proof (outside skew window) rejected.
    await expect(
      verifyDpopProof(proof, {
        htm: "POST",
        htu: "https://as.example.com/oauth/token",
        now: T0 + 10 * 60_000,
      }),
    ).rejects.toThrow(/iat/);
  });

  test("a proof must be typed dpop+jwt and signed with ES256", async () => {
    const expected = { htm: "GET", htu: "https://as.example.com/x", now: T0 };
    const good = await proofWith({ typ: "dpop+jwt", alg: "ES256" });
    await expect(verifyDpopProof(good, expected)).resolves.toBeDefined();
    const wrongType = await proofWith({ typ: "JWT", alg: "ES256" });
    await expect(verifyDpopProof(wrongType, expected)).rejects.toThrow("typ");
    const wrongAlg = await proofWith({ typ: "dpop+jwt", alg: "HS256" });
    await expect(verifyDpopProof(wrongAlg, expected)).rejects.toThrow("alg");
  });

  test("malformed input is an OAuth error, not a crash", async () => {
    const lookup = async () => undefined;
    for (const token of ["a.b.c", "bnVsbA.bnVsbA.x", "%.%.%"]) {
      await expect(verifySignedJwt(lookup, token)).rejects.toMatchObject({ name: "OAuthError" });
      await expect(
        verifyDpopProof(token, { htm: "GET", htu: "https://as.example.com/x", now: T0 }),
      ).rejects.toMatchObject({ name: "OAuthError" });
    }
  });
});
