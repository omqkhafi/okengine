/**
 * `okengine/search`: the column, the query, the fusion, and search through
 * `fx.store(db)` in a flow. The PostgreSQL cases need `OKE_TEST_POSTGRES_URL` (an
 * admin login, PostgreSQL 16 or later): the logins `okm roles apply` creates,
 * and the schema applied with `okm generate` and `okm migrate apply`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, table, t } from "okmodel/pg";

import { postgresDriver } from "../../drivers/postgres.ts";
import { oke } from "../../kernel/app.ts";
import { signedPostgres, type SignedPostgres } from "../../kernel/signed-db.fixture.ts";
import { OKE_TEST_POSTGRES_URL } from "../../tables/test-helpers.ts";
import { createTestApp, type TestApp } from "../../test/create-test-app.ts";
import { createStoreRuntime } from "./runtime.ts";
import { searchApp, searchSchema, type SearchTenancy } from "./search.fixture.ts";
import { arabicEnglish, fuse, searchFor, searchText } from "./search.ts";

const KEY = "search-test-context-key-0123456789abcdefgh";

describe("searchFor()", () => {
  test("any word, in the language of the column", () => {
    expect(searchFor("standing desks")).toEqual({
      for: "standing desks",
      match: "any-word",
      language: arabicEnglish,
    });
    expect(searchFor("desk", { language: "english" }).language).toBe("english");
  });

  test("long text is cut, never inside a character, and empty text is a blank", () => {
    expect(searchFor("a".repeat(20_000)).for).toHaveLength(1000);
    expect(searchFor(`${"a".repeat(999)}😀`).for).toBe("a".repeat(999));
    expect(searchFor("").for).toBe(" ");
  });
});

describe("searchText()", () => {
  const generated = (search: ReturnType<typeof searchText>) => {
    const app = schema({
      tables: [table("notes", { title: t.text(), body: t.text().nullable(), search })],
      searchLanguages: [arabicEnglish],
    });
    const catalog = app.catalog as unknown as {
      objects: { identity: { name: string }; definition: { generated?: { expression: string } } }[];
    };
    return catalog.objects.find((o) => o.identity.name === "search")?.definition.generated
      ?.expression;
  };

  test("one weighted vector per column, the configuration as text", () => {
    expect(generated(searchText({ title: "A", body: "B" }))).toBe(
      "setweight(to_tsvector('oke_ar_en'::regconfig, coalesce(title, '')), 'A')" +
        " || setweight(to_tsvector('oke_ar_en'::regconfig, coalesce(body, '')), 'B')",
    );
    expect(generated(searchText({ title: "D" }, { language: "english" }))).toBe(
      "setweight(to_tsvector('english'::regconfig, coalesce(title, '')), 'D')",
    );
  });

  test("a field the table does not have stops the schema from loading", () => {
    expect(() => generated(searchText({ titel: "A" }))).toThrow(
      "Table notes has no column handle named titel",
    );
  });

  test("weights and the language are checked", () => {
    const refused = (run: () => unknown) =>
      expect(run).toThrow(expect.objectContaining({ code: 1127 }));
    refused(() => searchText({}));
    refused(() => searchText({ title: "E" as never }));
    refused(() => searchText({ title: "A" }, { language: "public.english" }));
    refused(() => searchText({ title: "A" }, { language: "english'); drop table x; --" }));
  });

  test("boot refuses a .hidden() source, by table and column", async () => {
    const notes = table("notes", {
      title: t.text(),
      pin: t.text().hidden(),
      search: searchText({ title: "A", pin: "B" }),
    });
    const runtime = createStoreRuntime({ drivers: { sql: postgresDriver }, sqlUrl: "memory://" });
    runtime.register(
      searchApp(schema({ tables: [notes], searchLanguages: [arabicEnglish] }) as never).db,
    );
    await expect(runtime.startModels()).rejects.toThrow(
      'table "notes" searches its .hidden() column "pin"',
    );
    await runtime.close();
  });
});

describe("fuse()", () => {
  test("an id high in both lists wins, and ties keep the order first seen", () => {
    expect(
      fuse([
        ["a", "b", "c"],
        ["b", "d"],
      ]),
    ).toEqual(["b", "a", "d", "c"]);
    expect(fuse([["a"], ["b"]])).toEqual(["a", "b"]);
  });

  test("limit, repeats, numbers and no lists", () => {
    expect(fuse([[1, 1, 2]], { limit: 1 })).toEqual([1]);
    // A repeat does not add to the score.
    expect(fuse([["a", "a"], ["b"]])).toEqual(["a", "b"]);
    expect(fuse<string>([])).toEqual([]);
  });

  test("k sets how much a first place counts", () => {
    const lists = [
      ["a", "x", "y", "b"],
      ["z", "w", "v", "b"],
    ];
    expect(fuse(lists, { k: 60 })[0]).toBe("b");
    expect(fuse(lists, { k: 0 })[0]).toBe("a");
  });
});

/** The documents each tenant holds. */
const DOCS = [
  { id: "en", title: "Standing desks", body: "Order one and ask for a refund." },
  { id: "ar", title: "اجتماع الفريق", body: "نناقش الميزانية يوم الأحد." },
  { id: "mix", title: "دليل VPN", body: "Reset the VPN password من الإعدادات." },
  { id: "body", title: "Office", body: "The desk by the window is free." },
];

type Call = (flow: string, input: object, tenant?: string) => Promise<unknown>;

/** What every driver and tenancy kind must do. */
function searchCases(tenancy: SearchTenancy, call: () => Call) {
  const tenant = tenancy === "none" ? undefined : "a";
  const ids = async (flow: string, input: object, as = tenant) =>
    ((await call()(flow, input, as)) as { id: string }[]).map((r) => r.id);

  beforeAll(async () => {
    await call()("add", { rows: DOCS }, tenant);
    if (tenancy !== "none") {
      await call()("add", { rows: [{ id: "other", title: "desk اجتماع VPN" }] }, "b");
    }
  });

  test("Arabic, English and mixed text, the title first", async () => {
    expect(await ids("search", { q: "desk" })).toEqual(["en", "body"]);
    expect(await ids("search", { q: "refunds" })).toEqual(["en"]);
    expect(await ids("search", { q: "الاجتماع" })).toEqual(["ar"]);
    expect((await ids("search", { q: "كلمة VPN password" }))[0]).toBe("mix");
    expect((await ids("search", { q: "الميزانية window" })).sort()).toEqual(["ar", "body"]);
  });

  test("another tenant's row is never found", async () => {
    if (tenancy === "none") return;
    expect(await ids("search", { q: "desk اجتماع VPN" })).not.toContain("other");
    expect(await ids("search", { q: "desk" }, "b")).toEqual(["other"]);
    expect(await call()("count", { q: "desk" }, "b")).toBe(1);
  });

  test("empty, blank and long text find nothing or are cut", async () => {
    expect(await ids("search", { q: "" })).toEqual([]);
    expect(await ids("search", { q: "   " })).toEqual([]);
    expect(await ids("search", { q: "x".repeat(20_000) })).toEqual([]);
    expect((await ids("search", { q: "desk ".repeat(4_000) }))[0]).toBe("en");
  });

  test("tsquery operators are plain text", async () => {
    for (const q of ["desk & !window:* (", "-desk", '"desk', "desk | <-> 'refund", "\\"]) {
      const found = await ids("search", { q });
      expect(found.includes("ar")).toBe(false);
      if (q !== "\\") expect(found).toContain("en");
    }
  });

  test("count and where take the same search", async () => {
    expect(await call()("count", { q: "desk" }, tenant)).toBe(2);
    expect(await ids("search", { q: "desk", id: "body" })).toEqual(["body"]);
    expect(await ids("where", { q: "desk" })).toEqual(["body", "en"]);
  });

  test("the vector is not on a row", async () => {
    const [row] = (await call()("search", { q: "refund" }, tenant)) as object[];
    expect(row).not.toHaveProperty("search");
  });

  test("an update changes what is found", async () => {
    await call()("rename", { id: "body", title: "Parking" }, tenant);
    expect(await ids("search", { q: "parking" })).toEqual(["body"]);
    expect(await ids("search", { q: "office" })).toEqual([]);
  });
}

/** `t.api.articles.<flow>` as one function. */
const caller =
  (harness: () => TestApp): Call =>
  async (flow, input, tenant) => {
    const result = await harness().api["articles"]![flow]!(
      input,
      tenant === undefined ? {} : { tenant },
    );
    if (result.error !== null) throw new Error(JSON.stringify(result.error));
    return result.data;
  };

/** The app around the flows; a tenant comes from the caller's Principal. */
const searchHost = (
  tenancy: SearchTenancy,
  db: ReturnType<typeof searchApp>["db"],
  bindings: ReturnType<typeof searchApp>["bindings"],
) =>
  oke({
    name: "search",
    stores: [db],
    bindings,
    autoBoot: false,
    ...(tenancy === "none" ? {} : { gate: { auth: { tenant: true } } }),
  });

const TENANCIES = ["none", "column", "rls"] as const;

for (const tenancy of TENANCIES) {
  describe(`search on PGlite, tenancy ${tenancy}`, () => {
    let harness: TestApp;
    beforeAll(async () => {
      const { db, bindings } = searchApp(searchSchema(tenancy, [KEY]).schema);
      const app = searchHost(tenancy, db, bindings);
      harness = await createTestApp(app, { capability: "open" });
    }, 60_000);
    afterAll(async () => {
      await harness?.app.stop();
    });
    searchCases(tenancy, () => caller(() => harness));
  });
}

const FIXTURE = new URL("./search.fixture.ts", import.meta.url).pathname;
const schemaSource = (tenancy: SearchTenancy) =>
  `import { searchSchema } from ${JSON.stringify(FIXTURE)};
export const appSchema = searchSchema("${tenancy}", [process.env.OKE_CONTEXT_KEY!]).schema;
`;

for (const tenancy of TENANCIES) {
  describe.skipIf(OKE_TEST_POSTGRES_URL === undefined)(
    `search on PostgreSQL, tenancy ${tenancy}`,
    () => {
      let database: SignedPostgres;
      let harness: TestApp;

      beforeAll(async () => {
        database = await signedPostgres(OKE_TEST_POSTGRES_URL!, schemaSource(tenancy), {
          OKE_CONTEXT_KEY: KEY,
        });
        const { db, bindings } = searchApp(searchSchema(tenancy, [KEY]).schema);
        const app = searchHost(tenancy, db, bindings);
        const store = createStoreRuntime({
          drivers: { sql: postgresDriver },
          sql: { app: { name: "app", primary: { url: database.urls.app } } },
          modelAdapter: "bun",
        });
        harness = await createTestApp(app, {
          capability: "open",
          boot: {
            elements: { store },
            config: { drivers: { store: { sql: { test: "postgres" } } } },
          },
        });
      }, 120_000);
      afterAll(async () => {
        await harness?.app.stop();
        await database?.drop();
      });
      searchCases(tenancy, () => caller(() => harness));
    },
  );
}
