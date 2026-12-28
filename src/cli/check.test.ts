import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CHECK_EXIT, runCheck, type CheckReport } from "./check.ts";

const repoNodeModules = new URL("../../node_modules", import.meta.url).pathname;
const tablesIndex = new URL("../tables/index.ts", import.meta.url).pathname;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oke-check-"));
  await mkdir(join(root, "db"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await symlink(repoNodeModules, join(root, "node_modules"));
  await Bun.write(
    join(root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({ schema: "./db/schema.ts", database: "postgres://localhost/x" });
`,
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const schemaModule = (opts: { engine: boolean; vault?: boolean; min18?: boolean }) => `
import { schema, table, t } from "okmodel/pg";
import { columnTenancy } from "okmodel/tenancy";
import { okeTables, okeVaultTables } from ${JSON.stringify(tablesIndex)};
const notes = table("notes", { id: t.identity(), title: t.text() });
export const appSchema = schema({
  tables: [${opts.engine ? "...okeTables," : ""}${opts.vault === true ? "...okeVaultTables," : ""} notes],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
void okeTables; void okeVaultTables;
`;

const accessPath = new URL("../elements/store/access.ts", import.meta.url).pathname;
const sessionPath = new URL("../elements/store/session.ts", import.meta.url).pathname;

/** A schema whose `notes` table uses `policies`, under one tenancy. */
const accessModule = (opts: { tenancy: "rls" | "column"; policies: string }) => `
import { schema, table, t } from "okmodel/pg";
import "okmodel/policy";
import { columnTenancy, rlsTenancy } from "okmodel/tenancy";
import { access } from ${JSON.stringify(accessPath)};
import { okeSession } from ${JSON.stringify(sessionPath)};
import { okeTables } from ${JSON.stringify(tablesIndex)};
const session = okeSession({ keys: ["check-test-context-key-0123456789abcdef"] });
const notes = table("notes", { id: t.identity(), title: t.text() }, { policies: ${opts.policies} });
export const appSchema = schema({
  tables: [...okeTables, notes],
  tenancy: ${opts.tenancy}Tenancy({ key: "tenantId", type: "text" }),
  session,
});
void columnTenancy; void rlsTenancy; void access;
`;

const appSource = (stores = ['store.sql("main", { schema: appSchema });'], extra = "") =>
  `import { store, vault } from "okengine";
import { appSchema } from "../db/schema.ts";
${stores.join("\n")}
${extra}
`;

async function check(options: { manifestPath?: string } = {}): Promise<{
  code: number;
  report: CheckReport;
  text: string;
}> {
  let text = "";
  const code = await runCheck({ rootDir: root, json: true, write: (t) => (text += t), ...options });
  return { code, report: JSON.parse(text) as CheckReport, text };
}

describe("oke check and access()", () => {
  const run = async (opts: Parameters<typeof accessModule>[0]) => {
    await Bun.write(join(root, "db/schema.ts"), accessModule(opts));
    await Bun.write(join(root, "src/app.ts"), appSource());
    return check();
  };
  const read = 'access(session, "notes", { read: "any" })';
  const shared = 'access(session, "notes", { shared: true, read: "any" })';

  test("a table with no tenant policy needs shared: true (it shows no rows)", async () => {
    const flagged = await run({ tenancy: "column", policies: read });
    expect(flagged.code).toBe(CHECK_EXIT.findings);
    expect(flagged.report.findings).toEqual([
      expect.objectContaining({ code: "access-no-tenant", file: "db/schema.ts" }),
    ]);
    expect((await run({ tenancy: "column", policies: shared })).report.findings).toEqual([]);
    expect((await run({ tenancy: "rls", policies: read })).report.findings).toEqual([]);
  });

  test("shared: true on a tenant table is refused", async () => {
    const { code, report } = await run({ tenancy: "rls", policies: shared });
    expect(code).toBe(CHECK_EXIT.couldNotRun);
    expect(report.error?.message).toContain("must be restrictive");
    expect(report.error?.message).toContain("shared: true");
  });

  test("a permissive policy on a tenant table is refused", async () => {
    const { code, report } = await run({
      tenancy: "rls",
      policies: "() => ({ wide: { using: { id: 1n } } })",
    });
    expect(code).toBe(CHECK_EXIT.couldNotRun);
    expect(report.error?.message).toContain("Policy wide on notes must be restrictive");
  });
});

describe("oke check", () => {
  test("clean: exit 0, floor and extensions declared", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    const { code, report } = await check();
    expect(report).toEqual({ ok: true, findings: [], minPostgres: 15, extensions: [] });
    expect(code).toBe(CHECK_EXIT.clean);
    expect(code).toBe(0);
  });

  test("human output names the schema, the floor and the extensions", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    let text = "";
    const code = await runCheck({ rootDir: root, write: (t) => (text += t) });
    expect(code).toBe(0);
    expect(text).toContain("db/schema.ts (appSchema)");
    expect(text).toContain("PostgreSQL 15 or later");
    expect(text).toContain("extensions: none");
    expect(text).toContain("no findings");
  });

  test("stale Manifest: the recorded catalog hash differs — exit 1", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    await Bun.write(
      join(root, "oke.manifest.json"),
      JSON.stringify({
        oke: "1.0",
        app: "x",
        stores: {
          main: {
            facet: "sql",
            okmodel: { catalogHash: "deadbeef".repeat(8), minPostgres: 15, extensions: [] },
          },
        },
      }),
    );
    const { code, report } = await check();
    expect(code).toBe(CHECK_EXIT.findings);
    expect(code).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      expect.objectContaining({ code: "catalog-hash-mismatch", file: "oke.manifest.json" }),
    ]);
    expect(report.findings[0]!.message).toContain('store "main"');
    expect(report.findings[0]!.message).toContain("deadbeefdead");
  });

  test("a Manifest store with no okmodel field is a warning, not a failure", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    await Bun.write(
      join(root, "oke.manifest.json"),
      JSON.stringify({ oke: "1.0", app: "x", stores: { main: { facet: "sql" } } }),
    );
    const { code, report } = await check();
    expect(code).toBe(CHECK_EXIT.clean);
    expect(report.findings).toEqual([]);
    expect(report.warnings).toEqual([expect.objectContaining({ code: "catalog-hash-missing" })]);
    expect(report.warnings![0]!.message).toContain('store "main"');
  });

  test("a Manifest that matches is clean; --manifest picks another file", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    const first = await check();
    expect(first.code).toBe(0);
    const { extractManifest } = await import("../compiler/extract.ts");
    const facts = JSON.parse(await Bun.file(join(root, ".oke/schema-facts.json")).text());
    const manifest = await extractManifest({ rootDir: root, schemaFacts: { file: facts } });
    await Bun.write(join(root, "built.json"), JSON.stringify(manifest));
    expect((await check({ manifestPath: "built.json" })).code).toBe(0);
  });

  test("missing table list: the built-in vault is on and no schema declares okeVaultTables", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(
      join(root, "src/app.ts"),
      appSource(undefined, 'export const key = vault("STRIPE_KEY", { description: "k" });'),
    );
    const { code, report } = await check();
    expect(code).toBe(1);
    expect(report.findings).toEqual([
      expect.objectContaining({ code: "missing-table-list", file: "db/schema.ts" }),
    ]);
    expect(report.findings[0]!.message).toContain("okeVaultTables");
    expect(report.findings[0]!.message).toContain('store "main"');
  });

  test("the vault list present: clean", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true, vault: true }));
    await Bun.write(
      join(root, "src/app.ts"),
      appSource(undefined, 'export const key = vault("STRIPE_KEY", { description: "k" });'),
    );
    expect((await check()).code).toBe(0);
  });

  test("the vault is not checked where it is not the built-in driver", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(
      join(root, "src/app.ts"),
      appSource(undefined, 'export const key = vault("STRIPE_KEY", { description: "k" });'),
    );
    let text = "";
    const code = await runCheck({
      rootDir: root,
      json: true,
      env: "dev",
      write: (t) => (text += t),
    });
    expect(code).toBe(0); // dev defaults to the env driver
  });

  test("no engine store: no OKModel store declares all of okeTables — exit 1", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: false }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    const { code, report } = await check();
    expect(code).toBe(1);
    expect(report.findings.map((f) => f.code)).toEqual(["no-engine-store"]);
    expect(report.findings[0]!.message).toContain('"main"');
  });

  test("several engine stores: two stores on one schema name both", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(
      join(root, "src/app.ts"),
      appSource([
        'store.sql("a", { schema: appSchema });',
        'store.sql("b", { schema: appSchema });',
      ]),
    );
    const { code, report } = await check();
    expect(code).toBe(1);
    expect(report.findings.map((f) => f.code)).toEqual(["several-engine-stores"]);
    expect(report.findings[0]!.message).toContain('"a", "b"');
  });

  test("could not run — no okmodel.config.ts: exit 2", async () => {
    await rm(join(root, "okmodel.config.ts"));
    const { code, report } = await check();
    expect(code).toBe(CHECK_EXIT.couldNotRun);
    expect(code).toBe(2);
    expect(report.ok).toBe(false);
    expect(report.error?.code).toBe("no-config");
  });

  test("could not run — the schema module throws: exit 2 names the file", async () => {
    await Bun.write(join(root, "db/schema.ts"), 'throw new Error("mid-edit");\n');
    await Bun.write(join(root, "src/app.ts"), appSource());
    const { code, report } = await check();
    expect(code).toBe(2);
    expect(report.error).toMatchObject({ code: "throws", file: "db/schema.ts" });
    expect(report.error?.message).toContain("mid-edit");
  });

  test("could not run — facts of another version: exit 2, file left alone", async () => {
    await Bun.write(join(root, "db/schema.ts"), schemaModule({ engine: true }));
    await Bun.write(join(root, "src/app.ts"), appSource());
    await mkdir(join(root, ".oke"), { recursive: true });
    const newer = JSON.stringify({ version: 3, generator: "okengine@9.0.0" });
    await Bun.write(join(root, ".oke/schema-facts.json"), newer);
    const { code, report } = await check();
    expect(code).toBe(2);
    expect(report.error?.code).toBe("version");
    expect(report.error?.message).toContain("okengine@9.0.0");
    expect(await Bun.file(join(root, ".oke/schema-facts.json")).text()).toBe(newer);
  });

  test("the floor and an extension the schema needs are reported", async () => {
    await Bun.write(
      join(root, "db/schema.ts"),
      `import { schema, sql, table, t } from "okmodel/pg";
import { extension } from "okmodel/ext";
import { columnTenancy } from "okmodel/tenancy";
import { okeTables } from ${JSON.stringify(tablesIndex)};
const people = table("people", { id: t.id().default(sql\`uuidv7()\`), email: t.citext() });
export const appSchema = schema({
  extensions: [extension("citext")],
  tables: [...okeTables, people],
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
});
`,
    );
    await Bun.write(join(root, "src/app.ts"), appSource());
    const { report, code } = await check();
    expect(report.error).toBeUndefined();
    expect(code).toBe(0);
    expect(report.minPostgres).toBe(18);
    expect(report.extensions).toEqual(["citext"]);
  });
});
