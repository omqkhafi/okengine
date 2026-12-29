/**
 * The search-by-meaning recipe of `elements/store/search.mdx`, run: the app's
 * own vector table, a `changed()` flow that embeds, a backfill flow, and both
 * searches fused with `fuse()`. Change this file and the page together.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { gt, index, inList, schema, table, t } from "okmodel/pg";
import { pgvector } from "okmodel/pg/pgvector";
import { watch } from "okmodel/pg/watch";
import { columnTenancy, rlsTenancy } from "okmodel/tenancy";

import { mockAiDriver } from "../../drivers/index.ts";
import { oke } from "../../kernel/app.ts";
import { flow } from "../../kernel/flow.ts";
import type { Fx } from "../../kernel/fx.ts";
import type { Binding } from "../../kernel/on.ts";
import { http } from "../../kernel/triggers.ts";
import { okeAuthTables, okeTables } from "../../tables/index.ts";
import { createTestApp, type TestApp } from "../../test/create-test-app.ts";
import { ai, createAiRuntime } from "../ai.ts";
import { sql } from "./declare.ts";
import { arabicEnglish, fuse, searchFor, searchText } from "./search.ts";
import { okeSession } from "./session.ts";

const KEY = "search-recipe-signing-key-0123456789-abcdef";
/** The dimensions of the mock embedder. */
const DIMS = 8;

const vec = pgvector();

const articles = table(
  "articles",
  {
    id: t.text().primaryKey(),
    title: t.text(),
    body: t.text().nullable(),
    search: searchText({ title: "A", body: "B" }),
  },
  {
    watch: watch({ feed: { keep: "7d" } }),
    indexes: (c) => [
      index(c.search).using("gin").global("search finds words first, then the tenant"),
    ],
  },
);

const articleVectors = table(
  "article_vectors",
  { articleId: t.text().primaryKey(), text: t.text(), embedding: vec.vector(DIMS) },
  {
    // `.global` is optional in `hnsw()`'s type; an index of the pack always has it.
    indexes: (c) => [
      vec.hnsw(c.embedding, { metric: "cosine" }).global!("nearest first, then the tenant"),
    ],
  },
);

const embedder = ai.model("embedder", { provider: "mock" });

interface Article {
  readonly id: string;
  readonly title: string;
  readonly body: string | null;
}

/** The part of the flow's client the recipe uses. */
interface Client {
  readonly articles: {
    find(options: object): Promise<Article[]>;
    one(options: object): Promise<Article | null>;
    insert(rows: object | object[]): Promise<unknown>;
    update(options: object): Promise<unknown>;
  };
  readonly article_vectors: {
    find(options: object): Promise<{ articleId: string; text: string }[]>;
    one(options: object): Promise<{ text: string } | null>;
    insert(row: object, options: object): Promise<unknown>;
    delete(options: object): Promise<unknown>;
  };
}

/** The app's flows, over a schema with the given tenancy. */
function recipe(tenancy: "column" | "rls") {
  const key = { key: "tenantId", type: "text" } as const;
  const db = sql("app", {
    schema: schema({
      tables: [...okeTables, ...okeAuthTables, articles, articleVectors],
      searchLanguages: [arabicEnglish],
      extensions: [vec],
      tenancy: tenancy === "column" ? columnTenancy(key) : rlsTenancy(key),
      session: okeSession({ keys: [KEY] }),
    }),
  });
  const client = (fx: Fx) => fx.store(db) as unknown as Client;

  /** Store the article's vector, unless the text it was made from has not changed. */
  async function embedArticle(fx: Fx, article: Article): Promise<void> {
    const { article_vectors } = client(fx);
    const text = `${article.title}\n${article.body ?? ""}`;
    const stored = await article_vectors.one({ where: { articleId: article.id } });
    if (stored?.text === text) return;
    const embedding = await fx.embed(embedder, text);
    await article_vectors.insert(
      { articleId: article.id, text, embedding: [...embedding] },
      { onConflict: { on: "articleId", update: ["text", "embedding"] } },
    );
  }

  const embed: Binding = {
    trigger: db.table("articles").changed(),
    flow: flow("articles.embed", {
      do: async (change: { op: string; key: { id?: string } }, fx) => {
        const { id } = change.key;
        if (id === undefined) return;
        const article = await client(fx).articles.one({ where: { id } });
        if (article === null) {
          await client(fx).article_vectors.delete({ where: { articleId: id } });
          return;
        }
        await embedArticle(fx, article);
      },
    }),
  };

  const route = (name: string, run: (input: any, fx: Fx) => Promise<unknown>): Binding => ({
    trigger: http.post(`/${name}`).public(),
    flow: flow(`articles.${name}`, { do: (input: unknown, fx) => run(input, fx) }),
  });

  const bindings: Binding[] = [
    embed,
    route("add", (input: { rows: object[] }, fx) => client(fx).articles.insert(input.rows)),
    route("rename", (input: { id: string; title: string }, fx) =>
      client(fx).articles.update({ where: { id: input.id }, set: { title: input.title } }),
    ),
    route("backfill", async (_input, fx) => {
      const { articles, article_vectors } = client(fx);
      let after = "";
      for (;;) {
        const rows = await articles.find({
          where: { id: gt(after) },
          orderBy: { id: "asc" },
          limit: 100,
        });
        if (rows.length === 0) return;
        const done = await article_vectors.find({
          select: ["articleId"],
          where: { articleId: inList(rows.map((row) => row.id)) },
          limit: rows.length,
        });
        const have = new Set(done.map((row) => row.articleId));
        for (const row of rows) if (!have.has(row.id)) await embedArticle(fx, row);
        after = rows.at(-1)!.id;
      }
    }),
    route("forget", (input: { id: string }, fx) =>
      client(fx).article_vectors.delete({ where: { articleId: input.id } }),
    ),
    route("vectors", (_input, fx) =>
      client(fx).article_vectors.find({
        select: ["articleId", "text"],
        orderBy: { articleId: "asc" },
        limit: 100,
      }),
    ),
    route("search", async (input: { q: string }, fx) => {
      const { articles, article_vectors } = client(fx);
      const meaning = await fx.embed(embedder, input.q);
      const words = await articles.find({
        select: ["id"],
        search: searchFor(input.q),
        limit: 50,
      });
      const near = await article_vectors.find({
        select: ["articleId"],
        orderBy: { embedding: vec.nearest([...meaning], "cosine") },
        limit: 50,
      });
      const ids = fuse([words.map((row) => row.id), near.map((row) => row.articleId)], {
        limit: 20,
      });
      const rows = await articles.find({ where: { id: inList(ids) }, limit: 20 });
      return ids.flatMap((id) => rows.filter((row) => row.id === id));
    }),
  ];
  return { db, bindings };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

function recipeCases(tenancy: "column" | "rls"): void {
  let harness: TestApp;
  /** Texts the embedder was asked for. */
  const embedded: string[] = [];

  beforeAll(async () => {
    const { db, bindings } = recipe(tenancy);
    const app = oke({
      name: "recipe",
      stores: [db],
      bindings,
      autoBoot: false,
      gate: { auth: { tenant: true } },
    });
    const aiRuntime = createAiRuntime({
      models: [embedder],
      defaultDriver: {
        id: "mock",
        open: async (options) => {
          const inner = await mockAiDriver.open(options);
          return {
            ...inner,
            embed: (request) => {
              embedded.push(String(request.input));
              return inner.embed!(request);
            },
          };
        },
      },
    });
    harness = await createTestApp(app, {
      capability: "open",
      boot: { elements: { ai: aiRuntime } },
    });
  }, 60_000);
  afterAll(async () => {
    await harness?.app.stop();
  });

  async function call<T>(name: string, input: object = {}): Promise<T> {
    const result = await harness.api["articles"]![name]!(input, { tenant: "a" });
    if (result.error !== null) throw new Error(JSON.stringify(result.error));
    return result.data as T;
  }
  const vectors = () => call<{ articleId: string; text: string }[]>("vectors");

  test("a written article is embedded once, and again only when its text changes", async () => {
    await call("add", {
      rows: [
        { id: "a", title: "Refunds", body: "How to ask for a refund" },
        { id: "b", title: "Desks", body: "Standing desks for the office" },
      ],
    });
    await until(async () => (await vectors()).length === 2);
    await call("rename", { id: "a", title: "Refund policy" });
    await until(async () => (await vectors())[0]!.text.startsWith("Refund policy"));
    await call("rename", { id: "a", title: "Refund policy" });
    await Bun.sleep(300);
    expect(embedded).toEqual([
      "Refunds\nHow to ask for a refund",
      "Desks\nStanding desks for the office",
      "Refund policy\nHow to ask for a refund",
    ]);
  });

  test("the backfill embeds only the rows with no vector", async () => {
    await call("forget", { id: "b" });
    embedded.length = 0;
    await call("backfill");
    expect(embedded).toEqual(["Desks\nStanding desks for the office"]);
    expect((await vectors()).map((row) => row.articleId)).toEqual(["a", "b"]);
  });

  test("search fuses the word matches with the nearest vectors", async () => {
    const rows = await call<Article[]>("search", { q: "desks" });
    // "b" is in both lists, "a" only among the nearest.
    expect(rows.map((row) => row.id)).toEqual(["b", "a"]);
  });
}

describe("search by meaning, columnTenancy", () => {
  recipeCases("column");
});

// OKModel 0.12.4: `unscoped().watch()` cannot write its cursor under rlsTenancy
// (OKM1701), so the change feed of a tenant table never runs. Fixed in 0.12.5.
describe.skip("search by meaning, rlsTenancy (needs OKModel 0.12.5)", () => {
  recipeCases("rls");
});
