/**
 * Personal columns in the Console, and what the SQL box may write: the grid, the
 * badge, the masked-patch guard and the SQL box mask `.sensitive()` columns, not
 * only what `classify` names, and a typed write on a table no tenant owns runs in a
 * column tenancy app. On PGlite and, when `OKE_TEST_POSTGRES_URL` is set, on
 * PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";

import { memoryDrivers } from "../../drivers/memory.ts";
import { pgliteDriver } from "../../drivers/pglite.ts";
import { postgresDriver } from "../../drivers/postgres.ts";
import { store } from "../../elements/store/declare.ts";
import { createStoreRuntime, type StoreRuntime } from "../../elements/store/runtime.ts";
import { okeSession } from "../../elements/store/session.ts";
import type { Manifest } from "../../manifest/types.ts";
import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { leaseSharedModelDb } from "../../test/shared-model-db.ts";
import { editStore, projectStoresList, queryStore, runStoreSql } from "./store.ts";

const session = okeSession({ keys: ["console-pii-context-key-0123456789abcdef"] });
const people = table(
  "people",
  {
    id: t.text().primaryKey(),
    fullName: t.text(),
    email: t.text().sensitive(),
    nickname: t.text().nullable(),
  },
  { tenancy: global("one directory") },
);
const tasks = table("tasks", {
  id: t.identity(),
  title: t.text(),
  ownerEmail: t.text().nullable().sensitive(),
});
const plans = table(
  "plans",
  { id: t.text().primaryKey(), email: t.text() },
  { tenancy: global("shared by every tenant") },
);
const piiSchema = schema({
  tables: [people, tasks, plans],
  casing: "snake",
  tenancy: columnTenancy({ key: "tenantId", type: "text" }),
  session,
});
const SOURCE = `import { schema, table, t } from "okmodel/pg";
import { columnTenancy, global } from "okmodel/tenancy";
import { okeSession } from ${JSON.stringify(new URL("../../elements/store/session.ts", import.meta.url).pathname)};
const session = okeSession({ keys: ["console-pii-context-key-0123456789abcdef"] });
const people = table("people", { id: t.text().primaryKey(), fullName: t.text(), email: t.text().sensitive(), nickname: t.text().nullable() }, { tenancy: global("one directory") });
const tasks = table("tasks", { id: t.identity(), title: t.text(), ownerEmail: t.text().nullable().sensitive() });
const plans = table("plans", { id: t.text().primaryKey(), email: t.text() }, { tenancy: global("shared by every tenant") });
export const piiSchema = schema({ tables: [people, tasks, plans], casing: "snake", tenancy: columnTenancy({ key: "tenantId", type: "text" }), session });
`;

const manifest = {
  oke: "1.0",
  app: "console-pii",
  tenancy: { enabled: true },
  stores: { db: { facet: "sql", tables: { people: {}, tasks: {}, plans: {} } } },
} as unknown as Manifest;

/** One of `items`, by a fixed sequence, so a failure repeats. */
function picker(seed: number) {
  return <T>(items: readonly T[]): T => {
    seed = (seed * 48271) % 2147483647;
    return items[seed % items.length]!;
  };
}

/** Lists over a personal and a plain table, many of them errors to PostgreSQL. */
function generatedTexts(): string[] {
  const sources = [
    "people p",
    "people",
    "tasks p",
    "people p JOIN plans q ON true",
    "plans q, people p",
    "people p JOIN tasks t ON true",
    "(people p CROSS JOIN plans q)",
    "(people p CROSS JOIN plans q) AS j",
    "people p JOIN plans q USING (id)",
    "people p, unnest(array[p.email]) u",
    "people p, jsonb_array_elements(to_jsonb(array[p.email])) u",
    "people p, generate_series(1, 1) u",
    "people p, LATERAL (VALUES (p.email)) u(v)",
    "public.people p",
  ];
  const values = (
    "email|p.email|p.id|p.full_name|nickname|owner_email|id|'lit'|1|p|people|q|u|u.u|v|u.v|j|j.email|" +
    "(p).email|(j).email|p.to_json|lower(p.email)|p.email::text|cast(email AS text)|p::text|to_json(p)|" +
    "row_to_json(p.*)|array[p.email]|array[p.id, p.full_name]|p.email || ''|coalesce(p.email, '')|" +
    'count(*)|count(email)|max(p.email)|(array[p.email])[1]|p.email COLLATE "C"|public.people.email|' +
    "concat_ws(',', p)|(p.id, p.email)|p.id = p.email|q.email|t.owner_email"
  ).split("|");
  const stars = ["*", "p.*", "q.*", "t.*", "u.*", "(p).*", "public.people.*", "public.tasks.*"];
  const labels = ["", "", " AS e", " AS order", " AS from", " AS limit", " e"];
  const pick = picker(7);
  const item = () => (pick([1, 2, 3, 4]) === 1 ? pick(stars) : `${pick(values)}${pick(labels)}`);
  const list = () => Array.from({ length: pick([1, 2, 2, 3]) }, item).join(", ");
  const texts = sources.flatMap((from) =>
    [...values, ...stars].map((value) => `SELECT ${value} FROM ${from}`),
  );
  for (let i = 0; i < 400; i += 1) texts.push(`SELECT ${list()} FROM ${pick(sources)}`);
  const writes = [
    "UPDATE people SET full_name = 'Q'",
    "UPDATE people p SET full_name = 'Q' FROM plans q",
    "UPDATE people SET full_name = email",
    "DELETE FROM people",
    "INSERT INTO people (id, full_name, email) VALUES ('g', 'Q', 'z')",
  ];
  for (let i = 0; i < 100; i += 1) {
    texts.push(`${pick(writes)} RETURNING ${list().replaceAll("p.", "people.")}`);
  }
  return texts;
}

const OPERATOR = { operator: "operator:test", operatorScopes: ["console:*"] };
const MASK = "[redacted]";

interface Case {
  runtime: StoreRuntime;
  database?: SignedPostgres;
  close(): Promise<void>;
}

async function pgliteCase(): Promise<Case> {
  const lease = await leaseSharedModelDb([piiSchema]);
  const runtime = createStoreRuntime({
    drivers: { sql: pgliteDriver, ...memoryDrivers },
    sqlUrl: "memory://",
    sql: { db: { name: "db", primary: { url: "memory://console-pii" } } },
    modelConnect: async () => lease.connect,
  });
  runtime.register(store.sql("db", { schema: piiSchema }));
  return {
    runtime,
    async close() {
      await runtime.close();
      lease.release();
    },
  };
}

async function postgresCase(): Promise<Case> {
  const database = await signedPostgres(OKE_TEST_POSTGRES_URL!, SOURCE);
  const before = {
    console: process.env.CONSOLE_DATABASE_URL,
    viewer: process.env.VIEWER_DATABASE_URL,
  };
  process.env.CONSOLE_DATABASE_URL = database.urls.console;
  process.env.VIEWER_DATABASE_URL = database.urls.viewer;
  const runtime = createStoreRuntime({
    drivers: { sql: postgresDriver, ...memoryDrivers },
    sql: { db: { name: "db", primary: { url: database.urls.app } } },
    modelAdapter: "bun",
  });
  // `classify` still works beside `.sensitive()`.
  runtime.register(
    store.sql("db", { schema: piiSchema, classify: { people: { nickname: { pii: true } } } }),
  );
  return {
    runtime,
    database,
    async close() {
      for (const [name, value] of [
        ["CONSOLE_DATABASE_URL", before.console],
        ["VIEWER_DATABASE_URL", before.viewer],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await runtime.close();
      await database.drop();
    },
  };
}

const variants: { name: string; open: () => Promise<Case> }[] = [
  { name: "pglite", open: pgliteCase },
  ...(OKE_TEST_POSTGRES_URL ? [{ name: "postgres", open: postgresCase }] : []),
];

for (const variant of variants) {
  describe(`Console personal columns, ${variant.name}`, () => {
    let box: Case;
    const browse = (child: string, revealPii = false) =>
      queryStore(box.runtime, manifest, { ref: "sql:db", child, revealPii, ...OPERATOR });
    const edit = (child: string, patch: Record<string, unknown>, id?: string) =>
      editStore(
        box.runtime,
        manifest,
        { ref: "sql:db", child, patch, ...OPERATOR, ...(id !== undefined ? { id } : {}) },
        { production: false },
      );

    beforeAll(async () => {
      box = await variant.open();
      await edit("people", { id: "p1", full_name: "Ada", email: "ada@acme.test" });
      await edit("tasks", { title: "t", owner_email: "ada@acme.test", tenant_id: "acme" });
    }, 60_000);

    afterAll(async () => {
      await box.close();
    });

    test("the grid masks a .sensitive() column until it is revealed", async () => {
      const masked = await browse("people");
      expect(masked.rows![0]).toMatchObject({ email: MASK, full_name: "Ada" });
      expect((await browse("people", true)).rows![0]!.email).toBe("ada@acme.test");
      expect((await browse("tasks")).rows![0]).toMatchObject({ owner_email: MASK, title: "t" });
    });

    test("another table's column of the same name stays clear", async () => {
      await edit("plans", { id: "free", email: "sales" });
      expect((await browse("plans")).rows).toEqual([{ id: "free", email: "sales" }]);
    });

    test("the mask is not written back over a .sensitive() column", async () => {
      await expect(edit("people", { email: MASK }, "p1")).rejects.toThrow("mask placeholder");
    });

    test("the table list flags .sensitive() columns", async () => {
      const { stores } = await projectStoresList({
        manifest,
        runtime: box.runtime,
        declaredFingerprint: "x",
        appliedFingerprint: "x",
      });
      const columns = (name: string) =>
        stores[0]!.children.find((child) => child.name === name)!.piiColumns;
      expect(columns("people")).toContain("email");
      expect(columns("tasks")).toContain("owner_email");
      expect(columns("plans")).toEqual([]);
    });

    if (variant.name !== "postgres") return;

    const sql = (text: string, extra: Partial<Parameters<typeof runStoreSql>[3]> = {}) =>
      runStoreSql(box.runtime, "sql:db", text, { manifest, ...OPERATOR, ...extra });
    const row = async (text: string) => (await sql(text)).rows[0];

    test("the SQL box masks what it can trace", async () => {
      for (const [text, expected] of [
        ["SELECT email AS e FROM people", { e: MASK }],
        ["SELECT p.email e, p.full_name FROM people AS p", { e: MASK, full_name: "Ada" }],
        ["SELECT lower(email) FROM people", { lower: MASK }],
        ["SELECT email || '!' AS x, id FROM people", { x: MASK, id: "p1" }],
        ["SELECT to_json(p) AS j FROM people p", { j: MASK }],
        ["SELECT * FROM people", { id: "p1", full_name: "Ada", email: MASK }],
        ["SELECT count(email) AS n FROM people", { n: "1" }],
        ["SELECT email FROM plans", { email: "sales" }],
        [
          "SELECT p.email, t.owner_email AS o FROM people p JOIN tasks t ON t.owner_email = p.email",
          { email: MASK, o: MASK },
        ],
        ["SELECT owner_email, owner_email FROM tasks", { owner_email: MASK, owner_email_2: MASK }],
        ["TABLE people", { id: "p1", full_name: "Ada", email: MASK }],
        ["SELECT * FROM tasks", { title: "t", owner_email: MASK }],
        ["SELECT t.*, 1 AS one FROM tasks t", { title: "t", owner_email: MASK, one: "1" }],
        ["SELECT id AS order, email FROM people", { order: "p1", email: MASK }],
        ["SELECT id AS limit, email FROM people", { limit: "p1", email: MASK }],
        ["SELECT id AS from, email FROM people;", { from: "p1", email: MASK }],
      ] as const) {
        const result = await sql(text);
        expect([text, result.rows[0]]).toMatchObject([text, expected]);
        expect([text, result.untraced]).toEqual([text, undefined]);
      }
      expect(await row("SELECT full_name FROM people")).toEqual({ full_name: "Ada" });
    });

    test("a text that cannot be traced has every value masked and says so", async () => {
      for (const text of [
        "SELECT e FROM (SELECT email AS e FROM people) s",
        "WITH s AS (SELECT email AS e FROM people) SELECT e FROM s",
        "SELECT title AS e FROM tasks UNION SELECT email FROM people",
        "SELECT (SELECT email FROM people LIMIT 1) AS e",
        "SELECT query_to_xml('select email from people', true, true, '') AS e",
        "SELECT u FROM people p, unnest(array[p.email]) u",
        "SELECT u.u FROM people p, unnest(array[p.email]) u",
        "SELECT x FROM people p, jsonb_array_elements(to_jsonb(array[p.email])) x",
        "SELECT j FROM (people p CROSS JOIN plans) AS j",
        "SELECT (t).* FROM tasks t",
        "SELECT public.tasks.* FROM tasks",
      ]) {
        const result = await sql(text);
        expect([text, result.untraced]).toEqual([text, true]);
        expect([text, Object.values(result.rows[0]!).every((v) => v === MASK)]).toEqual([
          text,
          true,
        ]);
        const clear = await sql(text, { revealPii: true });
        expect(clear.untraced).toBeUndefined();
        expect(JSON.stringify(clear.rows)).not.toContain(MASK);
      }
      // No table in it holds anything personal: there is nothing to trace.
      const plain = await sql("SELECT e FROM (SELECT id AS e FROM plans) s");
      expect(plain.untraced).toBeUndefined();
      expect(plain.rows).toEqual([{ e: "free" }]);
    });

    test("a write on a global table previews and applies, and RETURNING is masked", async () => {
      const text = "UPDATE people SET full_name = 'Grace' WHERE id = 'p1' RETURNING email AS e";
      const preview = await sql(text, { preview: true });
      expect(preview).toMatchObject({ affected: 1, preview: true, rows: [{ e: MASK }] });
      expect((await browse("people")).rows![0]!.full_name).toBe("Ada");
      expect(await sql(text)).toMatchObject({ affected: 1, preview: false });
      expect((await browse("people")).rows![0]!.full_name).toBe("Grace");
      const moved = await sql("UPDATE people SET full_name = email RETURNING full_name", {
        preview: true,
      });
      expect(moved).toMatchObject({ untraced: true, rows: [{ full_name: MASK }] });
      const reserved = await sql("UPDATE people SET full_name = 'Q' RETURNING id AS order, email", {
        preview: true,
      });
      expect(reserved).toMatchObject({ rows: [{ order: "p1", email: MASK }] });
    });

    test("a write on a tenant table, or on a target that cannot be resolved, is refused", async () => {
      for (const [text, message] of [
        ["UPDATE tasks SET title = 'x'", /Refused: "tasks"/],
        ["DELETE FROM public.tasks", /Refused: "public\.tasks"/],
        ["UPDATE nope SET title = 'x'", /Refused: "nope"/],
        ["UPDATE \"People\" SET full_name = 'x'", /Refused: "People"/],
        ["UPDATE other.people SET full_name = 'x'", /Refused: "other\.people"/],
      ] as const) {
        await expect(sql(text, { tenant: "acme" })).rejects.toThrow(message);
      }
      expect((await browse("tasks")).rows![0]!.title).toBe("t");
    });

    test("no generated list shows a personal value under the mask", async () => {
      const marker = "marker@leak.test";
      await edit("people", { email: marker, nickname: marker }, "p1");
      await edit("tasks", { owner_email: marker }, "1");
      let answered = 0;
      const leaked: string[] = [];
      for (const text of generatedTexts()) {
        const result = await sql(text, { preview: true }).catch(() => undefined);
        if (result === undefined) continue;
        answered += 1;
        if (JSON.stringify(result.rows).toLowerCase().includes("marker")) leaked.push(text);
      }
      expect(leaked).toEqual([]);
      // Most of the run must be texts PostgreSQL answers, or it checks nothing.
      expect(answered).toBeGreaterThan(300);
      expect(
        JSON.stringify((await sql("SELECT email FROM people", { revealPii: true })).rows),
      ).toContain(marker);
    }, 30_000);
  });
}
