/**
 * Console Store projection + preview dual-test (console §9.5).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DryRunWriteIsolationError, withDryRun } from "../../kernel/dry-run.ts";
import type { Manifest } from "../../manifest/types.ts";
import { BOOKINGS_MANIFEST, bookingsRuntime } from "./bookings-store.fixture.ts";
import {
  createManifestStoreRuntime,
  deleteStore,
  editStore,
  isKnownConsoleSqlGate,
  isStoreSqlWrite,
  projectStoresList,
  getStoreFile,
  queryStore,
  runStoreSql,
  tenancyDeclared,
  tenancyEnabled,
  willNotFireFor,
} from "./store.ts";

const MANIFEST: Manifest = {
  oke: "1.0",
  app: "store-console-test",
  tenancy: { isolation: "row" },
  flows: {
    "bookings.create": {
      trigger: { http: { method: "POST", path: "/bookings" } },
      effects: {
        reads: ["sql:bookings"],
        writes: ["sql:bookings"],
        emits: ["order-placed"],
      },
    },
    "fulfillment.onOrder": {
      trigger: { signal: "order-placed" },
      effects: {
        writes: ["sql:shipments"],
        sends: ["booking-confirmed"],
      },
    },
  },
  signals: {
    "order-placed": { delivery: "once", retries: 3, deadLetter: true },
  },
  stores: {
    db: {
      facet: "sql",
      tables: {
        bookings: {
          columns: { email: { pii: true } },
        },
        shipments: {},
      },
    },
    sessions: { facet: "kv" },
    uploads: { facet: "files" },
    docs: { facet: "index" },
  },
  channels: {
    "booking-confirmed": { medium: "email", locales: ["en"] },
  },
};

const MANIFEST_NO_TENANCY: Manifest = {
  ...MANIFEST,
  tenancy: undefined,
  app: "notes-shaped",
};

describe("tenancyDeclared", () => {
  test("true only when manifest.tenancy is set", () => {
    expect(tenancyDeclared(MANIFEST)).toBe(true);
    expect(tenancyDeclared(MANIFEST_NO_TENANCY)).toBe(false);
    expect(tenancyDeclared(null)).toBe(false);
  });
});

describe("projectStoresList", () => {
  test("groups facets and surfaces will-not-fire from effects", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const {
      stores,
      tenancyDeclared: tenancy,
      tenants,
    } = await projectStoresList({
      manifest: MANIFEST,
      runtime,
      declaredFingerprint: "decl",
      appliedFingerprint: "decl",
      runs: [
        {
          flow: "bookings.mine",
          replicaLagMs: 120,
          tenant: "t1",
          effects: [{ kind: "read", resource: "sql:bookings" } as never],
        },
      ],
    });

    expect(tenancy).toBe(true);
    expect(tenants).toContain("t1");
    const db = stores.find((s) => s.ref === "sql:db");
    expect(db).toBeDefined();
    expect(db!.children.map((c) => c.name)).toEqual([
      "bookings",
      "shipments",
      "indexes",
      "functions",
      "triggers",
      "extensions",
      "policies",
    ]);
    expect(db!.children.find((c) => c.name === "indexes")?.kind).toBe("index");
    const bookings = db!.children.find((c) => c.name === "bookings");
    expect(bookings?.willNotFire.signals).toContain("order-placed");
    expect(bookings?.cache.producedByRead).toBe("computed:sql:bookings");
    expect(bookings?.piiColumns).toContain("email");
    expect(db!.replicaLagMs).toBe(120);
    expect(db!.migrationDrift?.drifted).toBe(false);

    const uploads = stores.find((s) => s.facet === "files");
    expect(uploads?.contentAddressed).toBe(true);
    expect(uploads?.driverId).toBe("memory");
    expect(uploads?.children[0]?.kind).toBeUndefined();
  });

  test("KV namespaces get distinct effectRefs so browse selection is unique", async () => {
    const { stores } = await projectStoresList({
      manifest: {
        oke: "1.0",
        app: "kv-ns",
        stores: {
          cache: { facet: "kv", namespaces: ["drafts", "triage-snooze"] },
        },
      },
      runtime: null,
      declaredFingerprint: "x",
      appliedFingerprint: null,
    });
    const cache = stores.find((s) => s.ref === "kv:cache");
    expect(cache?.children.map((c) => c.effectRef)).toEqual(["kv:drafts", "kv:triage-snooze"]);
  });

  test("no tenancy → empty tenants, flag false", async () => {
    const { tenancyDeclared: tenancy, tenants } = await projectStoresList({
      manifest: MANIFEST_NO_TENANCY,
      runtime: null,
      declaredFingerprint: "x",
      appliedFingerprint: null,
    });
    expect(tenancy).toBe(false);
    expect(tenants).toEqual([]);
  });

  test("tenants are the ones seen in runs", async () => {
    expect(tenancyEnabled({ ...MANIFEST, tenancy: { isolation: "row", enabled: true } })).toBe(
      true,
    );
    const { tenants } = await projectStoresList({
      manifest: { ...MANIFEST, tenancy: { isolation: "row", enabled: true } },
      runtime: null,
      declaredFingerprint: "x",
      appliedFingerprint: null,
      runs: [
        { flow: "x", tenant: "globex" } as never,
        { flow: "x", tenant: "acme" } as never,
        { flow: "y", tenant: "acme" } as never,
      ],
    });
    expect([...tenants].sort()).toEqual(["acme", "globex"]);
  });
});

describe("willNotFireFor", () => {
  test("reads emits and sends from writer flows — does not guess", () => {
    const w = willNotFireFor(MANIFEST, ["fulfillment.onOrder"]);
    expect(w.channels).toEqual(["booking-confirmed"]);
    expect(w.signals).toEqual([]);
  });
});

describe("index driver resolution", () => {
  test("console manifest runtime uses the shared boot switch (memory default)", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const decl = runtime.declarations.get("index:docs");
    expect(decl).toBeDefined();
    const handle = (await runtime.open(decl!, {
      effects: { reads: ["index:docs"], writes: ["index:docs"] },
    })) as import("../../elements/store.ts").VectorIndexStoreFxHandle;
    expect(handle.driverId).toBe("memory");
    await handle.upsert("d1", [1, 0, 0], { t: 1 });
    const hits = await handle.search([1, 0, 0], 1);
    expect(hits[0]?.id).toBe("d1");
    expect(hits[0]?.meta).toEqual({ t: 1 });
    await runtime.close();
  });
});

describe("queryStore index", () => {
  test("lists documents and ranks a human query", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const handle = (await runtime.openRef("index:docs", {
      effects: { writes: ["index:docs"] },
    })) as import("../../elements/store.ts").VectorIndexStoreFxHandle;
    await handle.upsert("iss_eng_184", [1, 0, 0], {
      identifier: "ENG-184",
      title: "Pulse graph on selected trace",
    });
    await handle.upsert("iss_sup_12", [0, 1, 0], {
      identifier: "SUP-12",
      title: "Customer cannot sign in",
    });

    const listed = await queryStore(runtime, MANIFEST, { ref: "index:docs", limit: 50 });
    expect(listed.hits?.map((hit) => hit.id).sort()).toEqual(["iss_eng_184", "iss_sup_12"]);

    const text = await queryStore(runtime, MANIFEST, {
      ref: "index:docs",
      q: "pulse graph",
      topK: 5,
    });
    expect(text.hits?.[0]?.id).toBe("iss_eng_184");

    const probe = await queryStore(runtime, MANIFEST, {
      ref: "index:docs",
      vector: [1, 0, 0],
      topK: 1,
    });
    expect(probe.hits?.[0]?.id).toBe("iss_eng_184");
    await runtime.close();
  });
});

describe("SQL rows on PGlite", () => {
  const ROW = { id: "b1", email: "secret@example.com", flight_id: "SK-119", seats: 2 };
  let box: Awaited<ReturnType<typeof bookingsRuntime>>;
  const browse = (extra: Partial<Parameters<typeof queryStore>[2]> = {}) =>
    queryStore(box.runtime, BOOKINGS_MANIFEST, { ref: "sql:db", child: "bookings", ...extra });
  const edit = (
    input: { id?: string; child?: string; patch: Record<string, unknown> },
    dryRun = false,
  ) =>
    editStore(
      box.runtime,
      BOOKINGS_MANIFEST,
      { ref: "sql:db", child: "bookings", ...input },
      { production: false, dryRun },
    );
  const sqlBox = (text: string, allowWrite = false) =>
    runStoreSql(box.runtime, "sql:db", text, { allowWrite });

  beforeEach(async () => {
    box = await bookingsRuntime([ROW]);
    // The first one starts PGlite.
  }, 30_000);
  afterEach(async () => {
    await box.close();
  });

  test("a classified column is masked until the read reveals it, and masked again after", async () => {
    const masked = await browse();
    expect(masked.rows).toEqual([{ ...ROW, email: "[redacted]" }]);
    expect(masked.masked).toBe(true);
    const clear = await browse({ revealPii: true });
    expect(clear.rows).toEqual([ROW]);
    expect(clear.masked).toBe(false);
    expect((await browse()).masked).toBe(true);
  });

  test("the list marks the classified column", async () => {
    const { stores } = await projectStoresList({
      manifest: BOOKINGS_MANIFEST,
      runtime: box.runtime,
      declaredFingerprint: "x",
      appliedFingerprint: "x",
    });
    const child = stores[0]?.children.find((c) => c.name === "bookings");
    expect(child?.piiColumns).toContain("email");
    expect(child).toMatchObject({ rls: true, rlsPolicyCount: 1 });
    expect(stores[0]?.catalogError).toBeUndefined();
  });

  test("an edit, an insert and a delete go through the client", async () => {
    expect(await edit({ id: "b1", patch: { flight_id: "SK-999" } })).toMatchObject({
      applied: true,
      dryRun: false,
    });
    await edit({ patch: { id: "b2", flight_id: "SK-200", seats: 4 } });
    const rows = (await browse({ revealPii: true })).rows;
    expect(rows).toEqual([
      { ...ROW, flight_id: "SK-999" },
      { id: "b2", email: null, flight_id: "SK-200", seats: 4 },
    ]);
    expect(
      await deleteStore(box.runtime, { ref: "sql:db", child: "bookings", ids: ["b1", "b2"] }),
    ).toEqual({ deleted: 2 });
    expect((await browse()).rows).toEqual([]);
  });

  test("a dry run changes nothing", async () => {
    expect(await edit({ patch: { id: "b-dry", seats: 1 } }, true)).toMatchObject({
      applied: false,
      dryRun: true,
    });
    await edit({ id: "b1", patch: { seats: 9 } }, true);
    expect((await browse({ revealPii: true })).rows).toEqual([ROW]);
  });

  test("an edit refuses the mask as a value", async () => {
    await expect(edit({ id: "b1", patch: { email: "[redacted]" } })).rejects.toThrow(
      /PII mask placeholder/,
    );
    expect((await browse({ revealPii: true })).rows).toEqual([ROW]);
  });

  test("a table outside the schema is an error that names it, not an empty list", async () => {
    const message = 'table "boking" is not in the schema of store "db"';
    await expect(browse({ child: "boking" })).rejects.toThrow(message);
    await expect(edit({ child: "boking", id: "1", patch: { a: 1 } })).rejects.toThrow(message);
    await expect(
      deleteStore(box.runtime, { ref: "sql:db", child: "boking", ids: ["1"] }),
    ).rejects.toThrow(message);
  });

  test("catalogs are what the schema declares, marked as declared", async () => {
    const indexes = await browse({ child: "indexes" });
    expect(indexes.rows?.map((row) => row.columns).sort()).toEqual(["email", "flight_id", "id"]);
    const policies = await browse({ child: "policies" });
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows![0]).toMatchObject({
      name: "seated",
      table: "bookings",
      command: "SELECT",
      permissive: "PERMISSIVE",
      code: expect.stringContaining("using: sql`"),
      no_code: null,
    });
    expect((await browse({ child: "triggers" })).rows).toEqual([]);
    expect((await browse({ child: "functions" })).rows).toEqual([]);
    expect((await browse({ child: "extensions" })).rows).toEqual([]);
    for (const row of [...indexes.rows!, ...policies.rows!]) expect(row.origin).toBe("declared");
  });

  test("a catalog object cannot be edited or deleted", async () => {
    for (const child of ["policies", "extensions", "indexes"]) {
      await expect(edit({ child, id: "x", patch: { drop: true } })).rejects.toThrow("is view only");
      await expect(deleteStore(box.runtime, { ref: "sql:db", child, ids: ["x"] })).rejects.toThrow(
        "is view only",
      );
    }
  });

  test("the SQL box needs PostgreSQL", async () => {
    await expect(sqlBox("SELECT id FROM bookings")).rejects.toThrow("The SQL box needs PostgreSQL");
  });

  test("a write is refused with the write scope too, and changes nothing", async () => {
    for (const text of [
      "UPDATE bookings SET seats = 8",
      "DELETE FROM bookings",
      "EXPLAIN ANALYZE DELETE FROM bookings",
      "CREATE TABLE t (id text)",
    ]) {
      await expect(sqlBox(text)).rejects.toThrow("console:store.sql:write");
      await expect(sqlBox(text, true)).rejects.toThrow(
        "Writing from the SQL box needs OKModel 0.12.5.",
      );
    }
    expect((await browse({ revealPii: true })).rows).toEqual([ROW]);
  });
});

describe("a Manifest with no live app", () => {
  test("lists the declared tables, and opening one says no database is connected", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const { stores } = await projectStoresList({
      manifest: MANIFEST,
      runtime,
      declaredFingerprint: "x",
      appliedFingerprint: null,
    });
    const db = stores.find((row) => row.ref === "sql:db");
    expect(db?.children.filter((c) => c.kind === "table").map((c) => c.name)).toEqual([
      "bookings",
      "shipments",
    ]);
    for (const child of ["bookings", "policies"]) {
      await expect(queryStore(runtime, MANIFEST, { ref: "sql:db", child })).rejects.toThrow(
        'no database is connected to store "db"',
      );
    }
    await expect(runStoreSql(runtime, "sql:db", "SELECT 1", { allowWrite: false })).rejects.toThrow(
      "no database is connected",
    );
    await runtime.close();
  });
});

describe("queryStore KV metadata", () => {
  test("kv browse returns remaining TTL and serialized size", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const { kv: declareKv } = await import("../../elements/store.ts");
    runtime.register(declareKv("sessions"));
    const kv = (await runtime.openRef("kv:sessions", {
      effects: { writes: ["kv:sessions"] },
    })) as import("../../elements/store.ts").KvStoreFxHandle;
    await kv.set("drafts:a", { n: 1 }, "1h");
    await kv.set("drafts:b", { n: 2 });

    const result = await queryStore(runtime, MANIFEST, {
      ref: "kv:sessions",
      child: "drafts",
    });
    const withTtl = result.keys?.find((e) => e.key === "drafts:a");
    const noTtl = result.keys?.find((e) => e.key === "drafts:b");
    expect(withTtl?.ttlMs).toBeGreaterThan(3_000_000);
    expect(withTtl?.sizeBytes).toBeGreaterThan(0);
    expect(noTtl?.ttlMs).toBeNull();
    expect(noTtl?.sizeBytes).toBeGreaterThan(0);
  });

  test("singleton kv store lists root keys, not child: prefix", async () => {
    const runtime = await createManifestStoreRuntime({
      oke: "1.0",
      app: "keel",
      stores: { drafts: { facet: "kv", namespaces: ["drafts"] } },
    });
    const { kv: declareKv } = await import("../../elements/store.ts");
    runtime.register(declareKv("drafts"));
    const kv = (await runtime.openRef("kv:drafts", {
      effects: { writes: ["kv:drafts"] },
    })) as import("../../elements/store.ts").KvStoreFxHandle;
    await kv.set("ENG-184", { title: "Pulse graph" }, "2h");

    const result = await queryStore(
      runtime,
      { oke: "1.0", app: "keel" },
      {
        ref: "kv:drafts",
        child: "drafts",
      },
    );
    expect(result.keys?.map((e) => e.key)).toEqual(["ENG-184"]);
    await runtime.close();
  });

  test("kv edit can set, preserve, and clear TTL; add creates a key", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const { kv: declareKv } = await import("../../elements/store.ts");
    runtime.register(declareKv("sessions"));
    const kv = (await runtime.openRef("kv:sessions", {
      effects: { writes: ["kv:sessions"] },
    })) as import("../../elements/store.ts").KvStoreFxHandle;
    await kv.set("drafts:a", { n: 1 }, "1h");

    await editStore(
      runtime,
      MANIFEST,
      { ref: "kv:sessions", key: "drafts:a", patch: { value: { n: 2 } } },
      { production: false, dryRun: false },
    );
    expect(await kv.get("drafts:a")).toEqual({ n: 2 });
    expect(await kv.ttlMs("drafts:a")).toBeGreaterThan(3_000_000);

    await editStore(
      runtime,
      MANIFEST,
      { ref: "kv:sessions", key: "drafts:a", patch: { ttl: "10m" } },
      { production: false, dryRun: false },
    );
    const afterTtl = await kv.ttlMs("drafts:a");
    expect(afterTtl).toBeGreaterThan(8 * 60_000);
    expect(afterTtl).toBeLessThanOrEqual(10 * 60_000);

    await editStore(
      runtime,
      MANIFEST,
      { ref: "kv:sessions", key: "drafts:a", patch: { ttl: null } },
      { production: false, dryRun: false },
    );
    expect(await kv.ttlMs("drafts:a")).toBeNull();

    await editStore(
      runtime,
      MANIFEST,
      { ref: "kv:sessions", key: "drafts:new", patch: { value: { ok: true }, ttl: "30m" } },
      { production: false, dryRun: false },
    );
    expect(await kv.get("drafts:new")).toEqual({ ok: true });
    expect(await kv.ttlMs("drafts:new")).toBeGreaterThan(20 * 60_000);
  });
});

describe("queryStore files + object get/put", () => {
  test("files browse returns sizeBytes; get and put round-trip", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const { files: declareFiles } = await import("../../elements/store.ts");
    runtime.register(declareFiles("uploads"));
    const files = (await runtime.openRef("files:uploads", {
      effects: { writes: ["files:uploads"] },
    })) as import("../../elements/store.ts").FilesStoreFxHandle;
    await files.put("docs/readme.txt", "hello files");

    const listed = await queryStore(runtime, MANIFEST, { ref: "files:uploads" });
    expect(listed.facet).toBe("files");
    expect(listed.keys?.[0]?.key).toBe("docs/readme.txt");
    expect(listed.keys?.[0]?.sizeBytes).toBeGreaterThan(0);

    const got = await getStoreFile(runtime, { ref: "files:uploads", key: "docs/readme.txt" });
    expect(got.encoding).toBe("utf8");
    expect(got.body).toBe("hello files");
    expect(got.contentType).toBe("text/plain");
    expect(got.truncated).toBe(false);

    await editStore(
      runtime,
      MANIFEST,
      {
        ref: "files:uploads",
        key: "docs/readme.txt",
        patch: { body: "updated", encoding: "utf8" },
      },
      { production: false, dryRun: false },
    );
    expect(new TextDecoder().decode((await files.get("docs/readme.txt"))!)).toBe("updated");

    const preview = await editStore(
      runtime,
      MANIFEST,
      {
        ref: "files:uploads",
        key: "docs/new.txt",
        patch: { body: "dry", encoding: "utf8" },
      },
      { production: false, dryRun: true },
    );
    expect(preview.dryRun).toBe(true);
    expect(await files.get("docs/new.txt")).toBeNull();

    await editStore(
      runtime,
      MANIFEST,
      {
        ref: "files:uploads",
        key: "docs/رخصة عمل.pdf",
        patch: { body: "pdf-bytes", encoding: "utf8", originalName: "رخصة عمل.pdf" },
      },
      { production: false, dryRun: false },
    );
    const afterPut = await queryStore(runtime, MANIFEST, { ref: "files:uploads" });
    const written = afterPut.keys?.find((k) => k.originalName === "رخصة عمل.pdf");
    expect(written?.key).toBeDefined();
    expect(written?.key.includes("رخصة")).toBe(false);
    expect(written?.key.endsWith(".pdf")).toBe(true);
    expect(await files.get("docs/رخصة عمل.pdf")).toBeNull();
    expect(afterPut.keys?.some((k) => k.key === ".oke/catalog.json")).toBe(false);

    const gotNamed = await getStoreFile(runtime, { ref: "files:uploads", key: written!.key });
    expect(gotNamed.originalName).toBe("رخصة عمل.pdf");

    const dryUnsafe = await editStore(
      runtime,
      MANIFEST,
      {
        ref: "files:uploads",
        key: "docs/вложения.png",
        patch: { body: "x", encoding: "utf8", originalName: "вложения.png" },
      },
      { production: false, dryRun: true },
    );
    expect(dryUnsafe.dryRun).toBe(true);
    const afterDry = await files.list("");
    expect(
      afterDry.some((k) => k.includes("вложения") || /docs\/file-[0-9a-f]{8}\.png$/.test(k)),
    ).toBe(false);
    await runtime.close();
  });
});

describe("isStoreSqlWrite", () => {
  test("matches DML, DDL, and EXPLAIN ANALYZE", () => {
    expect(isStoreSqlWrite("SELECT 1")).toBe(false);
    expect(isStoreSqlWrite("EXPLAIN SELECT 1")).toBe(false);
    expect(isStoreSqlWrite("EXPLAIN ANALYZE SELECT 1")).toBe(true);
    expect(isStoreSqlWrite("CREATE TABLE t (id text)")).toBe(true);
    expect(isStoreSqlWrite("GRANT SELECT ON t TO public")).toBe(true);
    expect(isStoreSqlWrite("ANALYZE t")).toBe(true);
  });
});

describe("isKnownConsoleSqlGate", () => {
  test("allows public and policy gates; refuses rate and unknown", () => {
    const manifest: Manifest = {
      ...MANIFEST,
      gates: {
        public: { kind: "policy" },
        member: { kind: "policy" },
        "rate:api": { kind: "rate", max: 10, per: "1m" },
      },
    };
    expect(isKnownConsoleSqlGate(manifest, "public")).toBe(true);
    expect(isKnownConsoleSqlGate(manifest, "member")).toBe(true);
    expect(isKnownConsoleSqlGate(manifest, "rate:api")).toBe(false);
    expect(isKnownConsoleSqlGate(manifest, "missing")).toBe(false);
    expect(isKnownConsoleSqlGate(null, "public")).toBe(true);
    expect(isKnownConsoleSqlGate(null, "member")).toBe(false);
  });
});

describe("preview dual test (withDryRun)", () => {
  test("console.store.preview rolls back writes via snapshot + withDryRun", async () => {
    const runtime = await createManifestStoreRuntime(MANIFEST);
    const { kv: declareKv } = await import("../../elements/store.ts");
    runtime.register(declareKv("sessions"));
    const kv = (await runtime.openRef("kv:sessions", {
      effects: { writes: ["kv:sessions"] },
    })) as import("../../elements/store.ts").KvStoreFxHandle;
    await kv.set("qty", { n: 100 });

    // Mechanism: withDryRun stubs send/ask; editStore dry-run also snapshots
    // the target key and restores it so the write does not persist.
    const preview = await editStore(
      runtime,
      MANIFEST,
      {
        ref: "kv:sessions",
        key: "qty",
        patch: { value: { n: 50 } },
      },
      { production: false, dryRun: true },
    );
    expect(preview.dryRun).toBe(true);
    expect(preview.applied).toBe(false);
    expect(preview.wouldHaveFired).toEqual([]);
    expect(await kv.get("qty")).toEqual({ n: 100 });

    // Live edit persists.
    await editStore(
      runtime,
      MANIFEST,
      {
        ref: "kv:sessions",
        key: "qty",
        patch: { value: { n: 50 } },
      },
      { production: false, dryRun: false },
    );
    expect(await kv.get("qty")).toEqual({ n: 50 });
  });

  test("DryRunWriteIsolationError is the refusal signal", () => {
    const err = new DryRunWriteIsolationError("driver cannot isolate");
    expect(err.code).toBe("dry_run_write_isolation");
  });

  test("withDryRun intercepts send/ask (kernel dual half)", async () => {
    const { wouldHaveFired } = await withDryRun(async () => {
      const { recordWouldHaveFired } = await import("../../kernel/dry-run.ts");
      recordWouldHaveFired("send", "booking-confirmed");
    });
    expect(wouldHaveFired).toEqual([{ kind: "send", resource: "booking-confirmed" }]);
  });
});
