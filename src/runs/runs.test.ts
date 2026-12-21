/**
 * Runs store acceptance:
 * - a run carries all declared dimensions with zero instrumentation
 * - outlier explanation correctly identifies the separating dimension on a seeded dataset
 * - a query spanning local and object-storage partitions returns one result set
 * - erasure renders a subject's archived fields unreadable without rewriting partitions
 * - fx.log lines are a field on the run, not a stream
 * - optional postgres / clickhouse drivers append + query
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fsDriver, memoryFilesDriver } from "../drivers/index.ts";
import { gate } from "../elements/gate.ts";
import { oke } from "../kernel/app.ts";
import { flow } from "../kernel/flow.ts";
import type { Fx } from "../kernel/fx.ts";
import { identityOf, type AuthnFacts, type JobIdentity } from "../kernel/principal.ts";
import { createRunTelemetry } from "../kernel/run-telemetry.ts";
import { on, resetBindings } from "../kernel/on.ts";
import { http } from "../kernel/triggers.ts";
import {
  SHREDDED,
  archiveFields,
  createMemorySubjectKeys,
  createRunsRuntime,
  explainOutliers,
  privacyErase,
  revealArchived,
  seedOutlierDataset,
  subjectKeyName,
  type WideEvent,
} from "./index.ts";
import { collectWideEvent } from "./collect.ts";
import { wideEventToRow, rowToWideEvent } from "./parquet.ts";

const temps: string[] = [];

afterEach(async () => {
  resetBindings();
  for (const t of temps.splice(0)) {
    await rm(t, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function tmpDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "oke-runs-test-"));
  temps.push(d);
  return d;
}

describe("zero-instrumentation dimensions", () => {
  test("a run carries declared dimensions without flow instrumentation", async () => {
    resetBindings();
    const runs = createRunsRuntime({
      driver: "memory",
      buildVersion: "1.2.3",
    });
    await runs.open();

    const member = gate.policy("member", ({ auth }) => !!auth.verified);

    on(
      http.get("/book").gate(member),
      flow("bookings.create", {
        plane: "user",
        cache: false,
        effects: { reads: ["sql:bookings"] },
        do: async (_input, fx) => {
          fx.log.info("booking started", { step: 1 });
          await fx.cache.set("k", "v");
          const hit = await fx.cache.get("k");
          expect(hit).toBe("v");
          return { ok: true };
        },
      }),
    );

    const app = oke({
      name: "runs-dims",
      runs,
      gate: { policies: [member] },
      fx: {
        auth: { userId: "user_42", scopes: new Set(["book:write"]), verified: true },
        tenant: { id: "org_a41" },
      },
    });

    const matched = app.router.match("GET", "/book");
    expect(matched).toBeTruthy();
    await app.execute(matched!.value.flow, {}, matched!.value.trigger);

    await runs.flush();
    const events = await runs.all();
    expect(events.length).toBe(1);
    const e = events[0]!;
    expect(e.flow).toBe("bookings.create");
    expect(e.unit).toBe("bookings");
    expect(e.trigger).toBe("http");
    expect(e.plane).toBe("user");
    expect(e.tenant).toBe("org_a41");
    expect(e.principal).toBe("user_42");
    expect(e.gates).toContain("member");
    expect(e.cache).toBe("hit");
    expect(e.buildVersion).toBe("1.2.3");
    expect(e.logs.length).toBe(1);
    expect(e.logs[0]!.message).toBe("booking started");
    expect(e.dimensions.flow).toBe("bookings.create");
    expect(e.dimensions.tenant).toBe("org_a41");
    expect(e.dimensions.cache).toBe("hit");
    expect(e.output).toEqual({ ok: true });

    await runs.close();
  });
});

describe("outlier explanation", () => {
  test("identifies the separating dimension on a seeded dataset", () => {
    const events = seedOutlierDataset({
      n: 1000,
      slowShare: 0.1,
      separatingDimension: "cache",
      separatingValue: "miss",
      slowDurationMs: 2000,
      fastDurationMs: 40,
    });
    const findings = explainOutliers(events, {
      select: (e) => e.durationMs >= 1000,
      minLift: 0.2,
    });
    expect(findings.length).toBeGreaterThan(0);
    const top = findings[0]!;
    expect(top.dimension).toBe("cache");
    expect(top.value).toBe("miss");
    expect(top.lift).toBeGreaterThan(0.5);
    expect(top.explanation).toMatch(/cache=miss/);
  });
});

describe("locality — local + object storage", () => {
  test("query spanning local and remote partitions returns one result set", async () => {
    const root = await tmpDir();
    const remoteBucket = await memoryFilesDriver.open({ name: "runs-remote" });
    // hot window 1 hour — events older than that go remote
    const hotWindowMs = 60 * 60 * 1000;
    const runs = createRunsRuntime({
      driver: "files",
      localRoot: root,
      remote: { bucket: remoteBucket },
      hotWindowMs,
    });
    await runs.open();

    const now = Date.now();
    const base = {
      flow: "ping",
      trigger: "http" as const,
      plane: "user" as const,
      gates: [] as string[],
      cache: "none" as const,
      effects: [],
      logs: [],
      error: null,
      principal: "u1",
      tenant: "t1",
      subjectId: "u1",
    };

    await runs.append({
      ...base,
      id: "recent",
      durationMs: 10,
      startedAt: now - 1000,
      endedAt: now,
      dimensions: { flow: "ping", locality: "local", duration_ms: 10 },
    });
    await runs.append({
      ...base,
      id: "archived",
      durationMs: 20,
      startedAt: now - hotWindowMs * 2,
      endedAt: now - hotWindowMs * 2 + 20,
      dimensions: { flow: "ping", locality: "remote", duration_ms: 20 },
    });
    await runs.flush();

    // Prove bytes landed in both buckets
    const localBucket = await fsDriver.open({ name: "check", root: root });
    const localKeys = await localBucket.list("runs/");
    const remoteKeys = await remoteBucket.list("runs/");
    expect(localKeys.some((k) => k.endsWith(".parquet"))).toBe(true);
    expect(remoteKeys.some((k) => k.endsWith(".parquet"))).toBe(true);

    const rows = await runs.query("SELECT id, dim_locality AS locality FROM runs ORDER BY id");
    expect(rows.length).toBe(2);
    const ids = rows.map((r) => String(r.id)).sort();
    expect(ids).toEqual(["archived", "recent"]);

    await runs.close();
    await localBucket.close();
    await remoteBucket.close();
  });
});

describe("crypto-shredding erasure", () => {
  test("erasure renders archived fields unreadable without rewriting partitions", async () => {
    const root = await tmpDir();
    const keys = createMemorySubjectKeys();
    const runs = createRunsRuntime({
      driver: "files",
      localRoot: root,
      subjectKeys: keys,
    });
    await runs.open();

    const subjectId = "user_erase_1";
    const archived = await archiveFields(keys, subjectId, {
      email: "alice@example.com",
      phone: "+966500000000",
    });
    expect(keys.has(subjectKeyName(subjectId))).toBe(true);

    const beforeReveal = await revealArchived(keys, subjectId, archived);
    expect(beforeReveal.email).toBe("alice@example.com");

    const startedAt = Date.now();
    await runs.append({
      id: "run_erase",
      flow: "profile.update",
      trigger: "http",
      plane: "user",
      tenant: "org_1",
      principal: subjectId,
      subjectId,
      gates: [],
      cache: "none",
      effects: [],
      logs: [],
      durationMs: 5,
      startedAt,
      endedAt: startedAt + 5,
      archived,
      dimensions: { flow: "profile.update", subject_id: subjectId },
      error: null,
    });
    await runs.flush();

    // Snapshot partition bytes before erase
    const bucket = await fsDriver.open({ name: "snap", root: root });
    const keysBefore = (await bucket.list("runs/")).filter((k) => k.endsWith(".parquet"));
    expect(keysBefore.length).toBeGreaterThan(0);
    const bytesBefore = await bucket.get(keysBefore[0]!);
    expect(bytesBefore).toBeTruthy();

    const result = privacyErase({ subjectId, subjectKeys: keys, write: () => {} });
    expect(result.deleted).toBe(true);
    expect(keys.has(subjectKeyName(subjectId))).toBe(false);

    const after = await revealArchived(keys, subjectId, archived);
    expect(after.email).toBe(SHREDDED);
    expect(after.phone).toBe(SHREDDED);

    // Partitions unchanged
    const bytesAfter = await bucket.get(keysBefore[0]!);
    expect(bytesAfter).toEqual(bytesBefore);

    // Query still returns the row (operational dims intact)
    const rows = await runs.query("SELECT id, subject_id FROM runs WHERE id = 'run_erase'");
    expect(rows.length).toBe(1);
    expect(rows[0]!.subject_id).toBe(subjectId);

    await runs.close();
    await bucket.close();
  });
});

describe("files persistence — reopen + retention", () => {
  function sample(id: string, startedAt: number): WideEvent {
    return {
      id,
      flow: "ping",
      trigger: "http",
      plane: "user",
      gates: [],
      cache: "none",
      effects: [],
      logs: [],
      error: null,
      durationMs: 4,
      startedAt,
      endedAt: startedAt + 4,
      dimensions: { flow: "ping" },
    };
  }

  test("reopen the same localRoot sees prior Parquet (not just in-process catalog)", async () => {
    const root = await tmpDir();
    const first = createRunsRuntime({ driver: "files", localRoot: root });
    await first.open();
    await first.append(sample("keep-me", Date.now()));
    await first.flush();
    await first.close();

    const second = createRunsRuntime({ driver: "files", localRoot: root });
    await second.open();
    const rows = await second.query("SELECT id FROM runs");
    expect(rows.map((r) => String(r.id))).toEqual(["keep-me"]);
    const all = await second.all();
    expect(all.map((e) => e.id)).toEqual(["keep-me"]);
    await second.close();
  });

  test("all() includes older Parquet after a new write in the same process", async () => {
    const root = await tmpDir();
    const first = createRunsRuntime({ driver: "files", localRoot: root });
    await first.open();
    await first.append(sample("old", Date.now() - 1000));
    await first.flush();
    await first.close();

    const second = createRunsRuntime({ driver: "files", localRoot: root });
    await second.open();
    await second.append(sample("new", Date.now()));
    await second.flush();
    const ids = (await second.all()).map((e) => e.id).sort();
    expect(ids).toEqual(["new", "old"]);
    await second.close();
  });

  test("retention.keep deletes partitions older than the window", async () => {
    const root = await tmpDir();
    const now = Date.parse("2026-08-16T12:00:00.000Z");
    const runs = createRunsRuntime({
      driver: "files",
      localRoot: root,
      retention: { keep: "7d" },
      now: () => now,
    });
    await runs.open();
    await runs.append(sample("stale", Date.parse("2026-08-01T12:00:00.000Z")));
    await runs.append(sample("fresh", Date.parse("2026-08-15T12:00:00.000Z")));
    await runs.flush();
    const ids = (await runs.all()).map((e) => e.id);
    expect(ids).toEqual(["fresh"]);
    await runs.close();
  });
});

describe("memory driver — lazy DuckDB", () => {
  test("all() works without opening DuckDB; query() still works", async () => {
    const runs = createRunsRuntime({ driver: "memory" });
    await runs.open();
    await runs.append({
      id: "m1",
      flow: "x",
      trigger: "internal",
      plane: "user",
      gates: [],
      cache: "none",
      effects: [],
      logs: [],
      error: null,
      durationMs: 1,
      startedAt: 1,
      endedAt: 2,
      dimensions: { flow: "x" },
    });
    expect((await runs.all()).map((e) => e.id)).toEqual(["m1"]);
    const rows = await runs.query("SELECT id FROM runs");
    expect(rows.map((r) => String(r.id))).toEqual(["m1"]);
    await runs.close();
  });
});

describe("optional drivers", () => {
  test("postgres driver appends and queries", async () => {
    const runs = createRunsRuntime({ driver: "postgres" });
    await runs.open();
    const t = Date.now();
    await runs.append({
      id: "pg1",
      flow: "x",
      trigger: "internal",
      plane: "user",
      gates: [],
      cache: "none",
      effects: [],
      logs: [],
      durationMs: 1,
      startedAt: t,
      endedAt: t + 1,
      dimensions: { flow: "x" },
      error: null,
    });
    const rows = await runs.query("SELECT count(*) AS count FROM oke_runs");
    expect(Number(rows[0]!.count)).toBe(1);
    await runs.close();
  });

  test("clickhouse driver appends and queries", async () => {
    const runs = createRunsRuntime({ driver: "clickhouse" });
    await runs.open();
    const t = Date.now();
    await runs.append({
      id: "ch1",
      flow: "y",
      trigger: "internal",
      plane: "user",
      gates: [],
      cache: "none",
      effects: [],
      logs: [],
      durationMs: 2,
      startedAt: t,
      endedAt: t + 2,
      dimensions: { flow: "y" },
      error: null,
    });
    const rows = await runs.query("SELECT count() AS count FROM oke_runs");
    expect(Number(rows[0]!.count)).toBe(1);
    await runs.close();
  });
});

describe("run record principal comes from the Principal", () => {
  function record(authn: AuthnFacts, job?: JobIdentity, plane: "user" | "operator" = "user") {
    const identity = identityOf(job ? "worker" : "http", "req_1", null, authn, job);
    const fx = {
      identity,
      auth: { userId: authn.userId },
      operator: { id: authn.operatorId },
      tenant: { id: null },
    } as unknown as Fx;
    return collectWideEvent({
      flow: { name: "t.flow", plane } as never,
      trigger: { kind: "http", gates: [] } as never,
      fx,
      ledger: { entries: [] } as never,
      telemetry: createRunTelemetry(),
      startedAt: 1,
      endedAt: 2,
    });
  }
  const base = { userId: null, operatorId: null, scopes: [] as string[] };

  test("user session", () => {
    const e = record({ ...base, userId: "user-1" });
    expect(e.principal).toBe("user-1");
    expect(e.actor).toBeUndefined();
    expect(e.subjectId).toBe("user-1");
  });

  test("API key: service id, creator as actor, subject unchanged", () => {
    const e = record({ ...base, userId: "user-1", apiKeyId: "key-9" });
    expect(e.principal).toBe("service:key-9");
    expect(e.actor).toBe("user-1");
    expect(e.dimensions.principal).toBe("service:key-9");
    expect(e.subjectId).toBe("user-1");
  });

  test("worker: system:<handler>", () => {
    const e = record(base, { handler: "flows.reindex", grants: [] });
    expect(e.principal).toBe("system:flows.reindex");
  });

  test("operator view-as: user id, operator as actor", () => {
    const e = record({ ...base, userId: "user-1", operatorId: "op-1" });
    expect(e.principal).toBe("user-1");
    expect(e.actor).toBe("op-1");
  });

  test("actor round-trips through the parquet row", () => {
    const e = record({ ...base, userId: "user-1", apiKeyId: "key-9" });
    expect(rowToWideEvent(wideEventToRow(e)).actor).toBe("user-1");
  });
});
