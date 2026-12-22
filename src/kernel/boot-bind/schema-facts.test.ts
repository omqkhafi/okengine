import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";

import { extractManifest } from "../../compiler/extract.ts";
import { store } from "../../elements/store.ts";
import { resetStores } from "../../elements/store/declare.ts";
import type { Manifest } from "../../manifest/types.ts";
import { describeSchemaFacts, schemaFactsOfStores } from "../../schema-facts/describe.ts";
import { okeTables, okeVaultTables } from "../../tables/index.ts";
import { oke } from "../app.ts";
import { resetFlowSeq } from "../flow.ts";
import { resetBindings } from "../on.ts";
import {
  checkSchemaFacts,
  resetSchemaFactsWarnForTests,
  schemaFactsFindings,
} from "./schema-facts.ts";

const tenancy = columnTenancy({ key: "tenantId", type: "text" });
const notesV1 = table("notes", { id: t.identity(), title: t.text() });
const notesV2 = table("notes", { id: t.identity(), title: t.text(), body: t.text().nullable() });

const withEngine = (...extra: Parameters<typeof schema>[0]["tables"]) =>
  schema({ tables: [...okeTables, ...extra], tenancy });

beforeEach(() => {
  resetSchemaFactsWarnForTests();
  resetStores();
  resetBindings();
  resetFlowSeq();
});
afterEach(() => {
  resetStores();
  resetBindings();
  resetFlowSeq();
});

/** The Manifest a build would have written for `schemaValue`. */
async function manifestFor(
  name: string,
  schemaValue: ReturnType<typeof schema>,
): Promise<Manifest> {
  const decl = store.sql(name, { schema: schemaValue });
  const facts = await schemaFactsOfStores([decl]);
  resetStores(); // a bare store.sql registers globally; the app under test declares its own
  return extractManifest({
    files: [
      { path: "s.ts", source: "export const s = 1;" },
      {
        path: "app.ts",
        source: `import { store } from "okengine"; import { s } from "./s.ts"; store.sql(${JSON.stringify(name)}, { schema: s });`,
      },
    ],
    schemaFacts: { stores: facts! },
  });
}

describe("boot — schema facts against the Manifest", () => {
  test("a Manifest built from the same schema: no finding", async () => {
    const live = withEngine(notesV1);
    const manifest = await manifestFor("main", live);
    const findings = await schemaFactsFindings({
      stores: [store.sql("main", { schema: live })],
      manifest,
      config: undefined,
      env: "test",
      vault: false,
    });
    expect(findings).toEqual([]);
  });

  test("stale: the live schema hashes differently from the Manifest — warns once, names the store", async () => {
    const manifest = await manifestFor("main", withEngine(notesV1));
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const options = {
        stores: [store.sql("main", { schema: withEngine(notesV2) })],
        manifest,
        config: undefined,
        env: "test" as const,
        vault: false,
      };
      await checkSchemaFacts(options);
      await checkSchemaFacts(options);
      const lines = warn.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.includes("records schema"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('store "main"');
      expect(lines[0]).toContain("oke build");
    } finally {
      warn.mockRestore();
    }
  });

  test("a Manifest recorded before schema facts (no okmodel field) is reported", async () => {
    const manifest = await extractManifest({
      files: [{ path: "a.ts", source: 'store.sql("main");' }],
    });
    resetStores();
    const findings = await schemaFactsFindings({
      stores: [store.sql("main", { schema: withEngine(notesV1) })],
      manifest,
      config: undefined,
      env: "test",
      vault: false,
    });
    expect(findings.map((f) => f.code)).toEqual(["catalog-hash-missing"]);
  });

  test("a store the Manifest does not have is not a finding", async () => {
    const findings = await schemaFactsFindings({
      stores: [store.sql("main", { schema: withEngine(notesV1) })],
      manifest: { oke: "1.0", app: "x" },
      config: undefined,
      env: "test",
      vault: false,
    });
    expect(findings).toEqual([]);
  });

  test("missing table list: built-in vault on, no okeVaultTables — names the list and the store", async () => {
    const live = withEngine(notesV1);
    const manifest = await manifestFor("main", live);
    const findings = await schemaFactsFindings({
      stores: [store.sql("main", { schema: live })],
      manifest,
      config: { drivers: { vault: "vault" } },
      env: "prod",
      vault: true,
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: "missing-table-list", store: "main" });
    expect(findings[0]!.message).toContain("okeVaultTables");
  });

  test("the vault list present: nothing to say", async () => {
    const full = schema({ tables: [...okeTables, ...okeVaultTables, notesV1], tenancy });
    const manifest = await manifestFor("main", full);
    expect(
      await schemaFactsFindings({
        manifest,
        env: "prod",
        stores: [store.sql("main", { schema: full })],
        config: { drivers: { vault: "vault" } },
        vault: true,
      }),
    ).toEqual([]);
  });

  test("the vault is not the built-in driver, or is not booted: nothing to say", async () => {
    const live = withEngine(notesV1);
    const manifest = await manifestFor("main", live);
    const base = { manifest, env: "prod" as const, stores: [store.sql("main", { schema: live })] };
    expect(
      await schemaFactsFindings({ ...base, config: { drivers: { vault: "env" } }, vault: true }),
    ).toEqual([]);
    expect(
      await schemaFactsFindings({ ...base, config: { drivers: { vault: "vault" } }, vault: false }),
    ).toEqual([]);
  });

  test("no engine store: warns naming the stores; several: names them", async () => {
    const appOnly = schema({ tables: [notesV1], tenancy });
    const manifest = await manifestFor("main", appOnly);
    const none = await schemaFactsFindings({
      stores: [store.sql("main", { schema: appOnly })],
      manifest,
      config: undefined,
      env: "test",
      vault: false,
    });
    expect(none.map((f) => f.code)).toEqual(["no-engine-store"]);
    expect(none[0]!.message).toContain('"main"');

    const engine = withEngine(notesV1);
    const many = await schemaFactsFindings({
      stores: [store.sql("a", { schema: engine }), store.sql("b", { schema: withEngine(notesV2) })],
      manifest,
      config: undefined,
      env: "test",
      vault: false,
    });
    expect(many.map((f) => f.code)).toEqual(["several-engine-stores"]);
    expect(many[0]!.message).toContain('"a", "b"');
  });

  test("facts of the same schema are one memoized run", async () => {
    const live = withEngine(notesV1);
    const a = await schemaFactsOfStores([store.sql("x", { schema: live })]);
    const b = await schemaFactsOfStores([store.sql("y", { schema: live })]);
    expect(a!["x"]).toBe(b!["y"]!);
    const fresh = await describeSchemaFacts(live);
    expect(fresh.catalogHash).toBe(a!["x"]!.catalogHash);
  });
});

describe("boot — OKModel schemas against the Manifest", () => {
  test("a boot with a Manifest and an OKModel store warns about a stale Manifest", async () => {
    const manifest = await manifestFor("main", withEngine(notesV1));
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const main = store.sql("main", { schema: withEngine(notesV2) });
      const app = oke({ name: "drift", stores: [main], env: "test", startScheduler: false });
      await app.boot({
        env: "test",
        startScheduler: false,
        manifest,
        config: { drivers: { store: { sql: "pglite" } } },
      } as never);
      await app.stop();
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(
        lines.some((l) => l.includes('oke boot: store "main": the Manifest records schema')),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  }, 30_000);

  test("a boot with no OKModel store never loads the slot", async () => {
    const mod = await import("./schema-facts.ts");
    const spy = spyOn(mod, "checkSchemaFacts");
    const app = oke({ name: "plain-boot", env: "test", startScheduler: false });
    await app.boot({
      env: "test",
      startScheduler: false,
      manifest: { oke: "1.0", app: "x" },
    } as never);
    await app.stop();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
