/**
 * An open live read or signal stream ends when its credential does: access-token expiry,
 * sign-out, API key revocation, a lost scope, a membership change.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, global } from "okmodel/tenancy";

import { createApiKey, createApiKeyStore, revokeApiKey } from "../auth/api-keys.ts";
import { emitAuthChange, type UserScopeSource } from "../auth/live-scopes.ts";
import { createSessionStore, issueSessionWithScopes, revokeFamily } from "../auth/sessions.ts";
import { signal } from "../elements/signal/declare.ts";
import { store } from "../elements/store/declare.ts";
import { gate } from "../elements/gate.ts";
import { okeTables } from "../tables/index.ts";
import { createTestApp, type TestApp } from "../test/create-test-app.ts";
import { oke } from "./app.ts";
import { createAppAuthBinding, verifyBearerOrApiKey, watchPrincipal } from "./auth-resolve.ts";
import { flow, type AnyFlowDef } from "./flow.ts";
import type { Fx } from "./fx.ts";
import { http } from "./triggers.ts";

const SECRET = "live-session-secret";
const feed = table(
  "live_session_feed",
  { id: t.identity(), title: t.text() },
  { tenancy: global("shared"), watch: watch() },
);
const appSchema = schema({
  tables: [...okeTables, feed],
  tenancy: columnTenancy({ key: "orgId", type: "text" }),
});
const db = store.sql("db", { schema: appSchema });
const member = gate.policy("member", ({ auth }) => !!auth.verified);

let harness: TestApp | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

const ticks = signal.live("live-session.ticks", { optional: true });

/** An app with one gated live read and signal stream, and its session store. */
async function setup(options: { scopes?: UserScopeSource } = {}) {
  const sessions = createSessionStore();
  const live = flow("feed.live", {
    effects: { reads: ["sql:live_session_feed"] },
    do: (_input: unknown, fx: Fx) =>
      fx.live(fx.store(db).live_session_feed, { query: { limit: 5 } }),
  });
  const tail = flow("ticks.live", {
    effects: { reads: ["signal:live-session.ticks"] },
    do: (_input: unknown, fx: Fx) => fx.live(ticks),
  });
  const app = oke({
    name: "live-session",
    env: "test",
    startScheduler: false,
    gate: {
      auth: {
        secret: SECRET,
        sessions,
        http: false,
        ...(options.scopes ? { scopes: options.scopes } : {}),
      },
      policies: [member],
    },
    stores: [db],
    signals: [ticks],
    bindings: [
      { trigger: http.get("/feed/live").gate(member), flow: live as AnyFlowDef },
      { trigger: http.get("/ticks/live").gate(member), flow: tail as AnyFlowDef },
    ],
    registry: "ignore",
  });
  const test = await createTestApp(app, { capability: "open" });
  harness = test;

  const signIn = (accessTtlMs = 60_000, scopes: string[] = []) =>
    issueSessionWithScopes(
      sessions,
      { secret: SECRET, accessTtlMs, now: () => test.clock.now() },
      { id: "u1", plane: "user", scopes },
    );

  /** Open the stream and wait for its first frame. */
  async function open(token: string, path = "/feed/live") {
    const res = await test.app.fetch(
      new Request(`http://localhost${path}`, {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    // A live read sends its rows at once; a signal stream waits for an event.
    if (path === "/ticks/live") await test.app.bootResult!.signal!.emit(ticks.name, { n: 1 });
    let text = dec.decode((await reader.read()).value);
    expect(text).toContain(path === "/ticks/live" ? '{"n":1}' : '"rows"');
    let pending: Promise<string> | undefined;
    const rest = () =>
      (pending ??= (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return text;
          text += dec.decode(value);
        }
      })());
    return {
      /** Everything sent, once the stream ends. */
      ended: (ms = 5_000) =>
        Promise.race([
          rest(),
          Bun.sleep(ms).then(() => {
            throw new Error("stream still open");
          }),
        ]),
      stillOpen: () => Promise.race([rest().then(() => false), Bun.sleep(300).then(() => true)]),
      close: () => reader.cancel(),
    };
  }

  return { sessions, signIn, open, clock: test.clock };
}

describe("a live read and its credential", () => {
  test("ends when the access token expires", async () => {
    const app = await setup();
    const issued = await app.signIn(1_000);
    const stream = await app.open(issued.accessToken);
    expect(await stream.stillOpen()).toBe(true);
    await app.clock.advance(2_000);
    const text = await stream.ended();
    expect(text).toEndWith(": oke:auth\n\ndata: [DONE]\n\n");
  }, 30_000);

  test("ends when the session is revoked", async () => {
    const app = await setup();
    const issued = await app.signIn();
    const other = await app.signIn();
    const stream = await app.open(issued.accessToken);
    revokeFamily(app.sessions, other.session.familyId);
    expect(await stream.stillOpen()).toBe(true);
    revokeFamily(app.sessions, issued.session.familyId);
    expect(await stream.ended()).toContain(": oke:auth");
  }, 30_000);

  test("ends when the user loses a scope, not on an unrelated role change", async () => {
    let held = ["notes:read"];
    const app = await setup({ scopes: () => held });
    const issued = await app.signIn(60_000, ["notes:read"]);
    const stream = await app.open(issued.accessToken);
    emitAuthChange({ kind: "role", roleId: "other" });
    emitAuthChange({ kind: "membership", tenantId: "t1", userId: "someone-else" });
    expect(await stream.stillOpen()).toBe(true);
    held = [];
    emitAuthChange({ kind: "grant", userId: "u1" });
    expect(await stream.ended()).toContain(": oke:auth");
  }, 30_000);

  test("ends on a membership change of the user", async () => {
    const app = await setup();
    const issued = await app.signIn();
    const stream = await app.open(issued.accessToken);
    emitAuthChange({ kind: "membership", tenantId: "t1", userId: "u1" });
    expect(await stream.ended()).toContain(": oke:auth");
  }, 30_000);
});

describe("a signal stream and its credential", () => {
  test("ends when the access token expires", async () => {
    const app = await setup();
    const issued = await app.signIn(1_000);
    const stream = await app.open(issued.accessToken, "/ticks/live");
    expect(await stream.stillOpen()).toBe(true);
    await app.clock.advance(2_000);
    expect(await stream.ended()).toEndWith(": oke:auth\n\ndata: [DONE]\n\n");
  }, 30_000);

  test("ends when the session is revoked", async () => {
    const app = await setup();
    const issued = await app.signIn();
    const stream = await app.open(issued.accessToken, "/ticks/live");
    expect(await stream.stillOpen()).toBe(true);
    revokeFamily(app.sessions, issued.session.familyId);
    expect(await stream.ended()).toContain(": oke:auth");
  }, 30_000);
});

describe("watching an API key", () => {
  test("ends on revoke, and at expiry", async () => {
    const auth = createAppAuthBinding({ secret: SECRET });
    const keys = createApiKeyStore();
    const make = (expiresAt?: number) =>
      createApiKey(keys, {
        plane: "user",
        name: "ci",
        scopes: [],
        creatorId: "u1",
        creatorScopes: [],
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      });
    const watched = async (secret: string) => {
      const principal = await verifyBearerOrApiKey(auth, secret, keys);
      const seen = { ended: false };
      watchPrincipal(principal, Date.now, () => {
        seen.ended = true;
      });
      return seen;
    };
    const revoked = await make();
    const expiring = await make(Date.now() + 200);
    const a = await watched(revoked.secret);
    const b = await watched(expiring.secret);
    expect([a.ended, b.ended]).toEqual([false, false]);
    await revokeApiKey(keys, revoked.row.id);
    expect([a.ended, b.ended]).toEqual([true, false]);
    await Bun.sleep(400);
    expect(b.ended).toBe(true);
  });
});
