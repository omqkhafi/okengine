import { describe, expect, test } from "bun:test";
import {
  assertLosslessRoundTrip,
  loadManifestSchema,
  ManifestValidationError,
  manifestSchemaUrl,
  parseManifest,
  serializeManifest,
  validateManifest,
} from "./validate.ts";

const skyportUrl = new URL("./fixtures/skyport.manifest.json", import.meta.url);
const baseUrl = new URL("./fixtures/base.manifest.json", import.meta.url);

describe("validateManifest", () => {
  test("schema document loads and declares oke 1.0", async () => {
    const schema = (await loadManifestSchema()) as {
      properties: { oke: { const: string } };
    };
    expect(schema.properties.oke.const).toBe("1.0");
    expect(manifestSchemaUrl().href).toContain("manifest.v1.schema.json");
  });

  test("accepts the Skyport manifest excerpt (expanded fixture)", async () => {
    const text = await Bun.file(skyportUrl).text();
    const value = JSON.parse(text) as unknown;
    const result = await validateManifest(value);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.app).toBe("skyport");
      expect(result.manifest.flows?.["bookings.create"]?.errors).toEqual(["FlightFull"]);
      expect(result.manifest.tenancy?.isolation).toBe("row");
    }
  });

  test("accepts the literal Skyport excerpt from the spec (string schema placeholders)", async () => {
    const excerptUrl = new URL("./fixtures/skyport.excerpt.json", import.meta.url);
    const text = await Bun.file(excerptUrl).text();
    const result = await validateManifest(JSON.parse(text));
    expect(result.ok).toBe(true);
  });

  test("accepts the base fixture", async () => {
    const text = await Bun.file(baseUrl).text();
    const result = await validateManifest(JSON.parse(text));
    expect(result.ok).toBe(true);
  });

  test("rejects a document with the wrong oke version", async () => {
    const result = await validateManifest({ oke: "2.0", app: "x" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.issues.some((i) => i.path === "/oke" || i.path === "/")).toBe(true);
    }
  });

  test("rejects a signal missing mandatory delivery", async () => {
    const result = await validateManifest({
      oke: "1.0",
      app: "x",
      signals: { ping: { retries: 1 } },
    });
    expect(result.ok).toBe(false);
  });

  test("rejects an invalid resource ref facet", async () => {
    const result = await validateManifest({
      oke: "1.0",
      app: "x",
      flows: {
        f: { effects: { reads: ["mongo:users"] } },
      },
    });
    expect(result.ok).toBe(false);
  });

  test("accepts signal resource refs on reads only", async () => {
    const reads = await validateManifest({
      oke: "1.0",
      app: "x",
      flows: {
        f: { effects: { reads: ["signal:notify"] } },
      },
    });
    expect(reads.ok).toBe(true);

    const writes = await validateManifest({
      oke: "1.0",
      app: "x",
      flows: {
        f: { effects: { writes: ["signal:notify"] } },
      },
    });
    expect(writes.ok).toBe(false);
  });

  test("parseManifest throws ManifestValidationError on invalid JSON", async () => {
    await expect(parseManifest("{")).rejects.toBeInstanceOf(ManifestValidationError);
  });

  test("parseManifest throws on schema-invalid documents", async () => {
    await expect(parseManifest(JSON.stringify({ oke: "1.0" }))).rejects.toBeInstanceOf(
      ManifestValidationError,
    );
  });

  test("round-trip parse/serialise is lossless for Skyport", async () => {
    const text = await Bun.file(skyportUrl).text();
    const again = await assertLosslessRoundTrip(text);
    expect(again.app).toBe("skyport");
    const serialised = serializeManifest(again);
    const third = await parseManifest(serialised);
    expect(third).toEqual(again);
  });

  test("round-trip parse/serialise is lossless for base", async () => {
    const text = await Bun.file(baseUrl).text();
    await assertLosslessRoundTrip(text);
  });
});

describe("manifest schema — OKModel store fields", () => {
  test("okmodel and engineTables are accepted, and optional", async () => {
    const parsed = await parseManifest(
      JSON.stringify({
        oke: "1.0",
        app: "a",
        stores: {
          main: {
            facet: "sql",
            okmodel: { catalogHash: "abc", minPostgres: 15, extensions: ["citext"] },
            engineTables: ["oke_kv"],
          },
          plain: { facet: "sql" },
        },
      }),
    );
    expect(parsed.stores?.["main"]?.okmodel?.minPostgres).toBe(15);
  });

  test("okmodel with a missing or unknown key is rejected", async () => {
    const bad = (okmodel: unknown) =>
      JSON.stringify({ oke: "1.0", app: "a", stores: { main: { facet: "sql", okmodel } } });
    await expect(parseManifest(bad({ catalogHash: "abc", minPostgres: 15 }))).rejects.toThrow();
    await expect(
      parseManifest(bad({ catalogHash: "abc", minPostgres: 15, extensions: [], extra: 1 })),
    ).rejects.toThrow();
  });

  test("a table's foreignKeys are accepted whole and rejected damaged", async () => {
    const withKeys = (foreignKeys: unknown) =>
      JSON.stringify({
        oke: "1.0",
        app: "a",
        stores: { main: { facet: "sql", tables: { posts: { foreignKeys } } } },
      });
    const references = { schema: "oke", table: "oke_runs", columns: ["id"] };
    const parsed = await parseManifest(
      withKeys([{ columns: ["run"], references, onDelete: "set null" }]),
    );
    expect(parsed.stores?.["main"]?.tables?.["posts"]?.foreignKeys?.[0]?.references).toEqual(
      references,
    );
    for (const bad of [
      [],
      [{ columns: ["run"] }],
      [{ columns: [], references }],
      [{ columns: ["run"], references: { table: "oke_runs" } }],
      [{ columns: ["run"], references, onDelete: "drop" }],
      [{ columns: ["run"], references, name: "posts_run_fkey" }],
    ]) {
      await expect(parseManifest(withKeys(bad))).rejects.toThrow();
    }
  });
});
