/**
 * What `mcpOauth` keeps and refuses, on the memory store and on SQL (PGlite;
 * real PostgreSQL when `OKE_TEST_POSTGRES_URL` is set).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { resetFlowSeq } from "../kernel/flow.ts";
import { resetBindings } from "../kernel/on.ts";
import { connectPostgres } from "../drivers/postgres.ts";
import type { SqlConnection } from "../drivers/types.ts";
import {
  applyEngineTables,
  isolatedPostgres,
  pgliteWithEngineTables,
} from "../tables/test-helpers.ts";
import {
  authorize,
  client,
  grant,
  instance,
  ISSUER,
  jwks,
  pkce,
  RESOURCE,
  type HarnessOptions,
  type Instance,
} from "./mcp-oauth-harness.ts";

const postgres = await isolatedPostgres();
const TABLES = { auth: true, oauth: true } as const;

interface Backend {
  readonly conn?: SqlConnection;
  close(): Promise<void>;
}

const backends: ReadonlyArray<readonly [string, boolean, () => Promise<Backend>]> = [
  ["memory", false, async () => ({ close: async () => {} })],
  ["sql (PGlite)", true, () => pgliteWithEngineTables(TABLES)],
  ...(postgres === undefined
    ? []
    : [
        [
          "sql (PostgreSQL)",
          true,
          async () => {
            const tables = await applyEngineTables(postgres.url, TABLES);
            const conn = await connectPostgres({ url: postgres.url });
            return {
              conn,
              close: async () => {
                await conn.close();
                await tables.close();
              },
            };
          },
        ] as const,
      ]),
];

afterEach(() => {
  resetBindings();
  resetFlowSeq();
});

const MINUTE = 60_000;

describe.each(backends)("mcpOauth — %s", (_name, durable, open) => {
  let backend: Backend;
  /** Moves forward only, so one test's rows are expired for none of the others. */
  let time = Date.now();
  const now = () => time;
  let users = 0;

  beforeAll(async () => {
    backend = await open();
  }, 60_000);
  afterAll(async () => {
    await backend.close();
  });

  /** An instance with a user of its own, on the shared store. */
  async function boot(over: HarnessOptions = {}): Promise<Instance> {
    const id = `user-${++users}`;
    return instance({ conn: backend.conn, now, user: () => id, ...over });
  }

  test("the signing key is published before the first token", async () => {
    const at = await boot();
    const published = await jwks(at);
    expect(published.status).toBe(200);
    expect(published.keys.length).toBeGreaterThan(0);
    expect(published.keys.every((key) => key.d === undefined)).toBe(true);
  });

  test("a code exchanged three times at once works once, and the replay ends the grant", async () => {
    const at = await boot();
    const agent = await client();
    const held = await grant(at);
    const all = await Promise.all([1, 2, 3].map(() => agent.exchange(at, held)));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    expect(all.filter((r) => r.error === "invalid_grant")).toHaveLength(2);
    const won = all.find((r) => r.status === 200)!;
    expect(await agent.call(at, won.access)).toBe(401);
    expect((await agent.refresh(at, won.refresh)).status).toBe(400);
  });

  test("a refresh token used three times at once works once, and the family ends", async () => {
    const at = await boot();
    const agent = await client();
    const first = await agent.signIn(at);
    const all = await Promise.all([1, 2, 3].map(() => agent.refresh(at, first.refresh)));
    expect(all.filter((r) => r.status === 200)).toHaveLength(1);
    const won = all.find((r) => r.status === 200)!;
    expect((await agent.refresh(at, won.refresh)).status).toBe(400);
    expect(await agent.call(at, won.access)).toBe(401);
  });

  test("replaying a used code later revokes the tokens it issued", async () => {
    const at = await boot();
    const agent = await client();
    const held = await grant(at);
    const issued = await agent.exchange(at, held);
    expect(await agent.call(at, issued.access)).toBe(200);
    time += 2 * MINUTE;
    expect((await agent.exchange(at, held)).error).toBe("invalid_grant");
    expect(await agent.call(at, issued.access)).toBe(401);
    expect((await agent.refresh(at, issued.refresh)).status).toBe(400);
  });

  test("a wrong verifier, client or DPoP proof does not use the code up", async () => {
    const at = await boot();
    const agent = await client();
    const held = await grant(at);
    expect((await agent.exchange(at, held, { code_verifier: "wrong" })).status).toBe(400);
    expect((await agent.exchange(at, held, { client_id: "https://x.example.com" })).status).toBe(
      400,
    );
    const unproven = await at.app.fetch(
      new Request(`${ISSUER}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", dpop: "not.a.proof" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: held.code,
          client_id: "https://client.example.com/oauth.json",
          redirect_uri: "https://client.example.com/callback",
          code_verifier: held.verifier,
          resource: RESOURCE,
        }),
      }),
    );
    expect(unproven.status).toBe(400);
    expect((await agent.exchange(at, held)).status).toBe(200);
  });

  test("reusing a refresh token ends that grant only, not the client's other one", async () => {
    const at = await boot();
    const agent = await client();
    const one = await agent.signIn(at);
    const two = await agent.signIn(at);
    const rotated = await agent.refresh(at, one.refresh);
    expect((await agent.refresh(at, one.refresh)).status).toBe(400);
    expect(await agent.call(at, rotated.access)).toBe(401);
    expect(await agent.call(at, two.access)).toBe(200);
    expect((await agent.refresh(at, two.refresh)).status).toBe(200);
  });

  test("behind a TLS proxy the proof names the resource's origin", async () => {
    const at = await boot();
    const agent = await client();
    const { access } = await agent.signIn(at);
    expect(await agent.call(at, access, "http://10.0.0.5:6530/mcp", RESOURCE)).toBe(200);
    expect(
      await agent.call(at, access, "http://10.0.0.5:6530/mcp", "http://10.0.0.5:6530/mcp"),
    ).toBe(401);
  });

  test("/oauth/authorize redirects from the issuer, not the request's origin", async () => {
    let signedIn: string | undefined;
    const at = await boot({ user: () => signedIn });
    const { challenge } = await pkce();
    const origin = "http://10.0.0.5:6530";
    const signIn = await authorize(at, challenge, {}, origin);
    expect(new URL(signIn.headers.get("location")!).origin).toBe(ISSUER);
    signedIn = "proxy-user";
    const consent = await authorize(at, challenge, {}, origin);
    expect(new URL(consent.headers.get("location")!).origin).toBe(ISSUER);
  });

  test("a consent is pending for 10 minutes and answered once", async () => {
    const at = await boot();
    const userId = at.user()!;
    const park = async () => {
      const { challenge } = await pkce();
      const response = await authorize(at, challenge);
      return new URL(response.headers.get("location")!).searchParams.get("consent")!;
    };
    const late = await park();
    time += 10 * MINUTE;
    await expect(at.flows.approve({ pendingId: late, userId })).rejects.toThrow("unknown");

    const pendingId = await park();
    const answers = await Promise.allSettled([
      at.flows.approve({ pendingId, userId }),
      at.flows.approve({ pendingId, userId }),
      at.flows.deny({ pendingId, userId }),
    ]);
    expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  });

  test("another user can neither see nor answer a pending consent", async () => {
    const at = await boot();
    const userId = at.user()!;
    const { challenge } = await pkce();
    const response = await authorize(at, challenge);
    const pendingId = new URL(response.headers.get("location")!).searchParams.get("consent")!;
    await expect(at.flows.view({ pendingId, userId: "someone-else" })).rejects.toThrow("mismatch");
    await expect(at.flows.deny({ pendingId, userId: "someone-else" })).rejects.toThrow("mismatch");
    expect((await at.flows.view({ pendingId, userId })).clientName).toBe("Test Agent");
  });

  test("a user lists consents and revokes one, which ends the client's tokens", async () => {
    const at = await boot();
    const userId = at.user()!;
    const agent = await client();
    const tokens = await agent.signIn(at);
    const unused = await grant(at);
    expect(await at.flows.list({ userId })).toMatchObject([
      { clientId: "https://client.example.com/oauth.json", scope: ["mcp:tools"] },
    ]);
    expect(await at.flows.list({ userId: "someone-else" })).toEqual([]);

    await at.flows.revoke({ userId, clientId: "https://client.example.com/oauth.json" });
    expect(await at.flows.list({ userId })).toEqual([]);
    expect(await agent.call(at, tokens.access)).toBe(401);
    expect((await agent.refresh(at, tokens.refresh)).status).toBe(400);
    expect((await agent.exchange(at, unused)).status).toBe(400);
    const { challenge } = await pkce();
    const again = await authorize(at, challenge);
    expect(new URL(again.headers.get("location")!).searchParams.has("consent")).toBe(true);
  });

  test("an access token ends with its 10 minutes and a refresh token with its 14 days", async () => {
    const at = await boot();
    const agent = await client();
    const tokens = await agent.signIn(at);
    time += 10 * MINUTE;
    expect(await agent.call(at, tokens.access)).toBe(401);
    time += 14 * 24 * 60 * MINUTE;
    expect((await agent.refresh(at, tokens.refresh)).error).toBe("invalid_grant");
  });

  test("an anonymous authorize fetches nothing", async () => {
    const fetched: string[] = [];
    const at = await boot({
      user: () => undefined,
      fetchDoc: async (url) => {
        fetched.push(url);
        return {};
      },
    });
    const response = await authorize(at, "c".repeat(43));
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/auth/sign-in");
    expect(fetched).toEqual([]);
  });

  test("a client_id on the issuer's host is refused without a fetch", async () => {
    const fetched: string[] = [];
    const at = await boot({
      fetchDoc: async (url) => {
        fetched.push(url);
        return {};
      },
    });
    const response = await authorize(at, "c".repeat(43), {
      client_id: "https://api.example.com/oauth.json",
    });
    expect(response.status).toBe(400);
    expect(fetched).toEqual([]);
  });

  describe.skipIf(!durable)("in a database", () => {
    test("a restart keeps keys, tokens and consents", async () => {
      const userId = "restarted";
      const first = await boot({ user: () => userId });
      const agent = await client();
      const tokens = await agent.signIn(first);
      const keys = (await jwks(first)).keys.map((key) => key.kid);
      await first.app.stop();

      const second = await boot({ user: () => userId });
      expect((await jwks(second)).keys.map((key) => key.kid)).toEqual(keys);
      expect(await agent.call(second, tokens.access)).toBe(200);
      expect((await agent.refresh(second, tokens.refresh)).status).toBe(200);
      const { challenge } = await pkce();
      const response = await authorize(second, challenge);
      expect(new URL(response.headers.get("location")!).searchParams.has("code")).toBe(true);
    });

    test("a consent is for one resource", async () => {
      const userId = "two-resources";
      const one = await boot({ user: () => userId });
      await (await client()).signIn(one);
      const other = await boot({
        user: () => userId,
        resource: "https://api.example.com/other",
      });
      const { challenge } = await pkce();
      const response = await authorize(other, challenge);
      expect(new URL(response.headers.get("location")!).searchParams.has("consent")).toBe(true);
    });

    test("a revocation reaches the other instance within 60 s", async () => {
      const userId = "two-instances";
      const a = await boot({ user: () => userId });
      const b = await boot({ user: () => userId });
      const agent = await client();
      const tokens = await agent.signIn(a);
      expect(await agent.call(b, tokens.access)).toBe(200);
      await a.flows.revoke({ userId, clientId: "https://client.example.com/oauth.json" });
      expect(await agent.call(a, tokens.access)).toBe(401);
      time += MINUTE;
      expect(await agent.call(b, tokens.access)).toBe(401);
    });

    test("another auth secret makes a new key; earlier tokens still verify", async () => {
      const userId = "rotated";
      const before = await boot({ user: () => userId });
      const agent = await client();
      const tokens = await agent.signIn(before);
      const [old] = (await jwks(before)).keys;

      const after = await boot({ user: () => userId, secret: "another-suite-secret" });
      const published = (await jwks(after)).keys.map((key) => key.kid);
      expect(published).toContain(old!.kid);
      expect(published.length).toBeGreaterThan(1);
      expect(await agent.call(after, tokens.access)).toBe(200);
      const next = await agent.refresh(after, tokens.refresh);
      expect(await agent.call(after, next.access)).toBe(200);
      time += 12 * MINUTE;
      await agent.signIn(after);
      expect((await jwks(after)).keys.map((key) => key.kid)).not.toContain(old!.kid);
    });

    test("a database that does not answer is 503, never invalid_token", async () => {
      const userId = "outage";
      let down = false;
      const conn = backend.conn!;
      const flaky: SqlConnection = {
        ...conn,
        driverId: conn.driverId,
        query: (statement, params) =>
          down ? Promise.reject(new Error("connection refused")) : conn.query(statement, params),
        exec: (statement, params) => conn.exec(statement, params),
      };
      const at = await boot({ conn: flaky, user: () => userId });
      const agent = await client();
      const tokens = await agent.signIn(at);
      down = true;
      time += 2 * MINUTE;
      expect(await agent.call(at, tokens.access)).toBe(503);
      expect((await agent.refresh(at, tokens.refresh)).status).toBe(503);
      expect((await jwks(at)).status).toBe(503);
      down = false;
      expect((await agent.refresh(at, tokens.refresh)).status).toBe(200);
    });
  });
});
