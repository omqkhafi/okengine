/**
 * Console whole-surface security gates (console §10).
 *
 * Walks the live `console.*` flow registry rather than hand-picked samples so
 * an 18th panel's flows are covered automatically.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueSession } from "../../auth/index.ts";
import { PII_MASK } from "../../elements/store/classify.ts";
import type { Binding } from "../../kernel/index.ts";
import type { Manifest } from "../../manifest/types.ts";
import type { WideEvent } from "../../runs/types.ts";
import type { ConsoleAppHandle } from "./app.ts";
import { AUTH_RATE_LIMIT } from "./auth-rate.ts";
import { bookingsRuntime, type BookingRow } from "./bookings-store.fixture.ts";
import { projectRun } from "./flows.ts";
import { maskWideEventForConsole, piiFieldNamesFromManifest } from "./runs-pii.ts";
import { startConsoleApp } from "./serve.ts";

/** Deduplicate console.* flows from the live binding registry. */
function consoleFlows(handle: ConsoleAppHandle) {
  const byName = new Map<string, { readonly name: string; readonly plane: string | undefined }>();
  for (const binding of handle.app.bindings) {
    const name = binding.flow.name;
    if (!name.startsWith("console.")) continue;
    byName.set(name, { name, plane: binding.flow.plane });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const PII_MANIFEST = {
  oke: "1.0" as const,
  app: "security-gate",
  stores: {
    db: {
      facet: "sql" as const,
      tables: {
        bookings: {
          columns: { email: { pii: true }, id: {} },
        },
      },
    },
  },
} satisfies Manifest;

describe("console security gates (whole surface)", () => {
  let cwd: string;
  let handle: ConsoleAppHandle;
  let operatorToken: string;
  let operatorId: string;

  beforeAll(async () => {
    cwd = await mkdtemp(join(tmpdir(), "oke-console-sec-"));
    handle = await startConsoleApp({
      cwd,
      secret: "test-secret-security-gate",
      silentClaim: true,
      manifest: PII_MANIFEST,
      runsIngestSecret: "gate-ingest-secret",
    });

    const claimRes = await handle.app.fetch(
      new Request("http://console.test/console/setup/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          claimCode: handle.state.claim.code,
          email: "ops@example.com",
          name: "Ops",
          password: "Password1234!",
        }),
      }),
    );
    expect(claimRes.status).toBe(200);
    const claimBody = (await claimRes.json()) as {
      data: { accessToken: string; operatorId: string };
    };
    operatorToken = claimBody.data.accessToken;
    operatorId = claimBody.data.operatorId;
  });

  let closeBookings: (() => Promise<void>) | undefined;
  /** Point the Console at a live store that holds `rows`, for one test. */
  const useBookings = async (rows: readonly BookingRow[]) => {
    const { runtime, close } = await bookingsRuntime(rows);
    handle.state.storeRuntime = runtime;
    closeBookings = close;
  };
  afterEach(async () => {
    if (closeBookings === undefined) return;
    handle.state.storeRuntime = null;
    await closeBookings();
    closeBookings = undefined;
  });

  afterAll(async () => {
    await handle.app.stop();
  });

  test("1. every registered console.* flow is plane:operator and rejects a user principal", async () => {
    const flows = consoleFlows(handle);
    expect(flows.length).toBeGreaterThan(20);

    for (const flow of flows) {
      expect(flow.plane).toBe("operator");
    }

    // HTTP compilers validate the body before the pipeline; walk execute()
    // so beforeHandle (plane check) runs with a user principal regardless of
    // each flow's input schema — same Forbidden the HTTP path returns once
    // the body is well-formed (proven for ping in console.test.ts).
    const failures: string[] = [];
    for (const binding of handle.app.bindings) {
      if (!binding.flow.name.startsWith("console.")) continue;
      const result = await handle.app.execute(binding.flow, {}, binding.trigger, {
        validated: true,
        principal: {
          plane: "user",
          userId: "user-plane-1",
          scopes: ["bookings:create"],
        },
      });
      const code = result.failure?.error?.code;
      if (code !== "Forbidden") {
        failures.push(`${binding.flow.name} → ${code ?? "no-failure"}`);
      }
    }
    expect(failures).toEqual([]);

    // Spot-check the HTTP path still returns 403 Forbidden for a valid body.
    const userSession = await issueSession(
      handle.state.sessions,
      { secret: handle.state.secret, now: handle.state.now },
      {
        id: "user-plane-http",
        plane: "user",
        scopes: ["bookings:create"],
      },
    );
    const httpRes = await handle.app.fetch(
      new Request("http://console.test/console/action/ping", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${userSession.accessToken}`,
        },
        body: JSON.stringify({ note: "escalate" }),
      }),
    );
    expect(httpRes.status).toBe(403);
    const httpBody = (await httpRes.json()) as { error: { code: string } };
    expect(httpBody.error.code).toBe("Forbidden");
  });

  test("5. PII-classified fields are masked on the shared Runs projection", () => {
    const pii = piiFieldNamesFromManifest(handle.state.manifest);
    expect(pii.has("email")).toBe(true);

    const event = {
      id: "run-pii-1",
      flow: "bookings.create",
      trigger: "http",
      plane: "user",
      tenant: null,
      principal: "user-1",
      gates: [],
      cache: "none",
      error: null,
      effects: [],
      logs: [
        {
          level: "info",
          message: "created",
          data: { email: "leak@example.com", id: "b1" },
          at: 1,
        },
      ],
      durationMs: 1,
      startedAt: 1,
      endedAt: 2,
      dimensions: {
        flow: "bookings.create",
        email: "leak@example.com",
        id: "b1",
      },
    } as unknown as WideEvent;

    const masked = maskWideEventForConsole(event, pii);
    expect(masked.dimensions.email).toBe(PII_MASK);
    expect(masked.dimensions.id).toBe("b1");
    expect(masked.logs[0]?.data?.email).toBe(PII_MASK);
    expect(masked.logs[0]?.data?.id).toBe("b1");

    const projected = projectRun(event, pii);
    expect(projected.dimensions.email).toBe(PII_MASK);
    expect(projected.logs[0]?.data?.email).toBe(PII_MASK);
  });

  test("5b. host ingest path cannot surface unmasked PII via GET /console/runs", async () => {
    // Ingest is serve-layer (not a console.* flow) — exercise append + list projection.
    const leak = "ingest-gate@example.com";
    const { handleRunsIngest, RUNS_INGEST_PATH } = await import("./runs-ingest.ts");
    const event = {
      id: "run-ingest-pii",
      flow: "bookings.create",
      unit: "bookings",
      trigger: "http",
      plane: "user" as const,
      gates: [],
      cache: "none" as const,
      effects: [],
      logs: [{ level: "info" as const, message: "x", data: { email: leak }, at: 1 }],
      durationMs: 1,
      startedAt: 1,
      endedAt: 2,
      dimensions: { email: leak, id: "b2" },
      input: { email: leak },
    };
    const ingest = await handleRunsIngest(
      new Request(`http://console.test${RUNS_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-oke-runs-ingest": "gate-ingest-secret",
        },
        body: JSON.stringify({ event }),
      }),
      handle,
    );
    expect(ingest.status).toBe(204);

    const listRes = await handle.app.fetch(
      new Request("http://console.test/console/runs", {
        headers: { authorization: `Bearer ${operatorToken}` },
      }),
    );
    expect(listRes.status).toBe(200);
    const body = (await listRes.json()) as {
      data: {
        runs: readonly { readonly id: string; readonly dimensions: Record<string, unknown> }[];
      };
    };
    const row = body.data.runs.find((r) => r.id === "run-ingest-pii");
    expect(row).toBeDefined();
    expect(row!.dimensions.email).toBe(PII_MASK);
    expect(JSON.stringify(body)).not.toContain(leak);
  });

  test("5c. store browse never returns unmasked PII without reveal; reveal is audited", async () => {
    const leak = "browse-gate@example.com";
    await useBookings([{ id: "b1", email: leak, seats: 2 }]);

    const browseRes = await handle.app.fetch(
      new Request("http://console.test/console/store/query", {
        method: "QUERY",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({ ref: "sql:db", child: "bookings" }),
      }),
    );
    expect(browseRes.status).toBe(200);
    const browseBody = (await browseRes.json()) as {
      data: { masked: boolean; rows?: readonly Record<string, unknown>[] };
    };
    expect(browseBody.data.masked).toBe(true);
    expect(browseBody.data.rows?.[0]?.email).toBe(PII_MASK);
    expect(JSON.stringify(browseBody)).not.toContain(leak);

    const revealRes = await handle.app.fetch(
      new Request("http://console.test/console/store/reveal", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({ ref: "sql:db", child: "bookings", id: "b1", column: "email" }),
      }),
    );
    expect(revealRes.status).toBe(200);
    const revealBody = (await revealRes.json()) as { data: { value: unknown } };
    expect(revealBody.data.value).toBe(leak);

    const runs = await handle.state.listRuns();
    const revealRuns = runs.filter((r: WideEvent) => r.flow === "console.store.reveal");
    const revealRun = revealRuns.find((r: WideEvent) =>
      r.logs.some((l) => l.message === "console.store.reveal"),
    );
    expect(revealRun).toBeDefined();
    const audit = revealRun!.logs.find((l) => l.message === "console.store.reveal");
    expect(audit!.data?.ref).toBe("sql:db");
    expect(audit!.data?.child).toBe("bookings");
    expect(audit!.data?.id).toBe("b1");
    expect(audit!.data?.column).toBe("email");
    expect(audit!.data?.operatorId).toBe(operatorId);
  }, 30_000);

  test("5d. store browse revealPii returns cleartext and is audited", async () => {
    const leak = "browse-all@example.com";
    await useBookings([{ id: "b2", email: leak, seats: 2 }]);

    const res = await handle.app.fetch(
      new Request("http://console.test/console/store/query", {
        method: "QUERY",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({ ref: "sql:db", child: "bookings", revealPii: true }),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { masked: boolean; rows?: readonly Record<string, unknown>[] };
    };
    expect(body.data.masked).toBe(false);
    expect(body.data.rows?.find((r) => r.id === "b2")?.email).toBe(leak);

    const runs = await handle.state.listRuns();
    const queryRuns = runs.filter((r: WideEvent) => r.flow === "console.store.query");
    const auditRun = queryRuns.find((r: WideEvent) =>
      r.logs.some((l) => l.message === "console.store.query.reveal"),
    );
    expect(auditRun).toBeDefined();
    const audit = auditRun!.logs.find((l) => l.message === "console.store.query.reveal");
    expect(audit!.data?.ref).toBe("sql:db");
    expect(audit!.data?.child).toBe("bookings");
    expect(audit!.data?.operatorId).toBe(operatorId);
  }, 30_000);

  test("5e. a store SQL reveal is audited, also when the store refuses the statement", async () => {
    const leak = "sql-console@example.com";
    await useBookings([{ id: "b3", email: leak, seats: 2 }]);

    // The masking of a statement's rows needs PostgreSQL: model-data.test.ts.
    const res = await handle.app.fetch(
      new Request("http://console.test/console/store/sql", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({
          ref: "sql:db",
          sql: `SELECT * FROM "bookings" WHERE "id" = 'b3'`,
          revealPii: true,
        }),
      }),
    );
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      error: { code: "StoreRefused", data: { kind: "sqlPglite" } },
    });
    expect(text).not.toContain(leak);

    const runs = await handle.state.listRuns();
    const audit = runs
      .filter((r: WideEvent) => r.flow === "console.store.sql")
      .flatMap((r: WideEvent) => r.logs)
      .find((l) => l.message === "console.store.sql.reveal");
    expect(audit?.data?.ref).toBe("sql:db");
    expect(audit?.data?.operatorId).toBe(operatorId);
  }, 30_000);

  test("5e2. the read scope alone writes through none of the store routes", async () => {
    await useBookings([{ id: "b4", seats: 2 }]);
    const reader = await issueSession(
      handle.state.sessions,
      { secret: handle.state.secret, now: handle.state.now },
      { id: operatorId, plane: "operator", scopes: ["console:store.sql:read"] },
    );
    const row = { ref: "sql:db", child: "bookings" };
    // The bookings schema has no access() policy: only the route's own check stands.
    const calls: readonly (readonly [string, object])[] = [
      ["sql", { ref: "sql:db", sql: "DELETE FROM bookings", preview: true }],
      ["sql", { ref: "sql:db", sql: "DELETE FROM bookings", allowWrite: true }],
      ["edit", { ...row, id: "b4", patch: { seats: 9 } }],
      ["edit", { ...row, id: "b4", patch: { seats: 9 }, commit: true }],
      ["preview", { ...row, id: "b4", patch: { seats: 9 } }],
      ["delete", { ...row, ids: ["b4"] }],
    ];
    for (const [route, body] of calls) {
      const res = await handle.app.fetch(
        new Request(`http://console.test/console/store/${route}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${reader.accessToken}`,
          },
          body: JSON.stringify(body),
        }),
      );
      expect([route, await res.json()]).toMatchObject([
        route,
        { error: { code: "StoreRefused", data: { kind: "writeScope" } } },
      ]);
    }
  }, 30_000);

  test("5f. store SQL lock reveal is audited as console.store.sql.stats.reveal", async () => {
    const res = await handle.app.fetch(
      new Request("http://console.test/console/store/sql/locks", {
        method: "QUERY",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({ ref: "sql:db", revealPii: true }),
      }),
    );
    expect(res.status).not.toBe(401);
    const runs = await handle.state.listRuns();
    const lockRuns = runs.filter((r: WideEvent) => r.flow === "console.store.sql.locks");
    const auditRun = lockRuns.find((r: WideEvent) =>
      r.logs.some((l) => l.message === "console.store.sql.stats.reveal"),
    );
    expect(auditRun).toBeDefined();
    const audit = auditRun!.logs.find((l) => l.message === "console.store.sql.stats.reveal");
    expect(audit!.data?.ref).toBe("sql:db");
    expect(audit!.data?.operatorId).toBe(operatorId);
  });

  test("5g. store KV slowlog reveal is audited as console.store.kv.stats.reveal", async () => {
    const res = await handle.app.fetch(
      new Request("http://console.test/console/store/kv/stats", {
        method: "QUERY",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${operatorToken}`,
        },
        body: JSON.stringify({ ref: "kv:cache", revealPii: true }),
      }),
    );
    expect(res.status).not.toBe(401);
    const runs = await handle.state.listRuns();
    const kvRuns = runs.filter((r: WideEvent) => r.flow === "console.store.kv.stats");
    const auditRun = kvRuns.find((r: WideEvent) =>
      r.logs.some((l) => l.message === "console.store.kv.stats.reveal"),
    );
    expect(auditRun).toBeDefined();
    const audit = auditRun!.logs.find((l) => l.message === "console.store.kv.stats.reveal");
    expect(audit!.data?.ref).toBe("kv:cache");
    expect(audit!.data?.operatorId).toBe(operatorId);
  });

  test("7. every registered console.* flow leaves a Runs entry when executed", async () => {
    const flows = consoleFlows(handle);
    const before = new Set((await handle.state.listRuns()).map((r: WideEvent) => r.flow));

    for (const flowMeta of flows) {
      if (before.has(flowMeta.name)) continue;
      const binding = handle.app.bindings.find((b: Binding) => b.flow.name === flowMeta.name);
      expect(binding).toBeDefined();
      try {
        await handle.app.execute(binding!.flow, {}, binding!.trigger, {
          validated: true,
          principal: {
            plane: "operator",
            operatorId,
          },
        });
      } catch {
        // Handler throws still record a wide event (pipeline catches).
      }
    }

    const after = await handle.state.listRuns();
    const names = new Set(after.map((r: WideEvent) => r.flow));
    const missing = flows.map((f) => f.name).filter((name) => !names.has(name));
    expect(missing).toEqual([]);
  });

  test("8. operator login is rate-limited (5 / 60s) like setup-claim", async () => {
    for (let i = 0; i < AUTH_RATE_LIMIT; i++) {
      const res = await handle.app.fetch(
        new Request("http://console.test/console/session/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "ops@example.com",
            password: "wrong-password",
          }),
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("AuthFailed");
    }

    const limited = await handle.app.fetch(
      new Request("http://console.test/console/session/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "ops@example.com",
          password: "Password1234!",
        }),
      }),
    );
    expect(limited.status).toBe(429);
    const limitedBody = (await limited.json()) as {
      error: { code: string };
    };
    expect(limitedBody.error.code).toBe("AuthRateLimited");

    // Sanity: a different email still authenticates under its own bucket.
    // (No second operator — AuthFailed, not rate-limited.)
    const other = await handle.app.fetch(
      new Request("http://console.test/console/session/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "other@example.com",
          password: "Password1234!",
        }),
      }),
    );
    const otherBody = (await other.json()) as { error: { code: string } };
    expect(otherBody.error.code).toBe("AuthFailed");

    void operatorToken;
  });
});
