/**
 * The engines under comparison. Each one is set up in its own database and
 * answers `search(query)` with document ids, best first.
 */
import { index, matches, relevance, schema, sql, t, table } from "okmodel/pg";
import { connect, open } from "okmodel/pg/bun";
import { pgvector } from "okmodel/pg/pgvector";
import { testing } from "okmodel/testing";

import {
  arabicEnglish,
  fuse,
  searchFor,
  searchText,
} from "../../elements/store/search.ts";
import { fakeEmbed, EMBED_DIMS } from "./embed.ts";
import { fold, foldSql } from "./fold.ts";
import { K } from "./metrics.ts";
import type { Doc } from "./testset.ts";

/** Rows fetched from each list before fusion. */
const FUSE_DEPTH = 50;

export interface Engine {
  readonly name: string;
  search(query: string, limit?: number): Promise<string[]>;
  close(): Promise<void>;
}

/** One `tsvector` column of an OKModel variant. */
export interface Lexical {
  readonly column: string;
  readonly language: "english" | "arabic" | "simple";
  readonly folded: boolean;
}

export interface Variant {
  readonly name: string;
  /** One column is one search. Two are searched apart and fused with RRF. */
  readonly columns: readonly Lexical[];
  /** Join the query words with `or` (`websearch_to_tsquery` reads it). Default: all words. */
  readonly anyWord?: boolean;
}

export const VARIANTS: readonly Variant[] = [
  {
    name: "english",
    columns: [{ column: "search", language: "english", folded: false }],
  },
  {
    name: "arabic",
    columns: [{ column: "search", language: "arabic", folded: false }],
  },
  {
    name: "simple",
    columns: [{ column: "search", language: "simple", folded: false }],
  },
  {
    name: "simple+fold",
    columns: [{ column: "search", language: "simple", folded: true }],
  },
  {
    name: "arabic+fold",
    columns: [{ column: "search", language: "arabic", folded: true }],
  },
  // Added after the first run, to separate "two columns" from "folding".
  {
    name: "two: arabic, english",
    columns: [
      { column: "search_ar", language: "arabic", folded: false },
      { column: "search_en", language: "english", folded: false },
    ],
  },
  {
    name: "two: arabic+fold, english",
    columns: [
      { column: "search_ar", language: "arabic", folded: true },
      { column: "search_en", language: "english", folded: false },
    ],
  },
];

/** The same columns, matching any word of the query. */
export function anyWordOf(variant: Variant): Variant {
  return { ...variant, name: `${variant.name}, any word`, anyWord: true };
}

/** `sql` text that OKModel stores as written. */
function sqlText(text: string) {
  return sql(
    Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray,
  );
}

function vectorOf(c: Lexical): string {
  const part = (source: string, weight: "A" | "B") =>
    `setweight(to_tsvector('${c.language}'::regconfig, ${c.folded ? foldSql(source) : source}), '${weight}')`;
  return `${part("title", "A")} || ${part("body", "B")}`;
}

/** The OKModel schema of one variant. */
export function variantSchema(variant: Variant) {
  const columns: Record<string, unknown> = {
    id: t.text(),
    title: t.text(),
    body: t.text(),
  };
  for (const c of variant.columns) {
    columns[c.column] = t.tsvector().generated(() => sqlText(vectorOf(c)));
  }
  const docs = table(
    "docs",
    columns as never,
    {
      indexes: (handles: Record<string, never>) =>
        variant.columns.map((c) => index(handles[c.column]!).using("gin")),
    } as never,
  );
  return schema({ tables: [docs] });
}

/** Open the OKModel client of a variant whose table already exists, as a search engine. */
export function variantEngine(url: string, variant: Variant): Engine {
  // The schema is built from data, so the client's row types are not known here.
  const db = connect(url, { schema: variantSchema(variant) }) as any;
  const one = async (
    c: Lexical,
    query: string,
    limit: number,
  ): Promise<string[]> => {
    let text = c.folded ? fold(query) : query;
    if (variant.anyWord) text = text.split(/\s+/).join(" or ");
    const options = { language: c.language };
    const rows: Array<{ id: string }> = await db.docs.find({
      select: ["id"],
      where: { [c.column]: matches(text, options) },
      orderBy: { [c.column]: relevance(text, options), id: "asc" },
      limit,
    });
    return rows.map((r) => r.id);
  };
  return {
    name: variant.name,
    search: async (query, limit = K) => {
      if (variant.columns.length === 1)
        return one(variant.columns[0]!, query, limit);
      const lists = await Promise.all(
        variant.columns.map((c) => one(c, query, FUSE_DEPTH)),
      );
      return fuse(lists).slice(0, limit);
    },
    close: () => db.close(),
  };
}

/** Set up one variant on an empty database and load the documents. */
export async function openVariant(
  url: string,
  variant: Variant,
  docs: readonly Doc[],
): Promise<Engine> {
  // `testing()` applies the catalog; it is left open so the tables stay.
  const harness = await testing(open({ url }), {
    schema: variantSchema(variant),
  });
  const engine = variantEngine(url, variant);
  const db = new Bun.SQL(url);
  for (const d of docs) {
    await db`insert into docs (id, title, body) values (${d.id}, ${d.title}, ${d.body})`;
  }
  await db.close();
  return {
    ...engine,
    close: async () => {
      await engine.close();
      await harness.close();
    },
  };
}

const searchDocs = table(
  "docs",
  {
    id: t.text(),
    title: t.text(),
    body: t.text(),
    search: searchText({ title: "A", body: "B" }),
  },
  { indexes: (c) => [index(c.search).using("gin")] },
);

/** What an app gets from `okengine/search`: its column, and `searchFor()` as the query. */
export async function openSearch(
  url: string,
  docs: readonly Doc[],
): Promise<Engine> {
  const app = schema({
    tables: [searchDocs],
    searchLanguages: [arabicEnglish],
  });
  // `testing()` applies the catalog; it is left open so the tables stay.
  const harness = await testing(open({ url }), { schema: app });
  const db = connect(url, { schema: app });
  for (const d of docs)
    await db.docs.insert({ id: d.id, title: d.title, body: d.body });
  return {
    name: "okengine/search",
    search: async (query, limit = K) => {
      const rows = await db.docs.find({
        select: ["id"],
        search: searchFor(query),
        limit,
      });
      return rows.map((r) => r.id);
    },
    close: async () => {
      await db.close();
      await harness.close();
    },
  };
}

const vector = pgvector();
const vectors = table(
  "doc_vectors",
  { id: t.text(), embedding: vector.vector(EMBED_DIMS) },
  { indexes: (c) => [vector.hnsw(c.embedding, { metric: "cosine" })] },
);

/** Vector search over the fake embeddings, alone or fused with a lexical engine. */
export async function openVector(
  url: string,
  docs: readonly Doc[],
): Promise<{ readonly alone: Engine; hybrid(lexical: Engine): Engine }> {
  const app = schema({ tables: [vectors], extensions: [vector] });
  const harness = await testing(open({ url }), { schema: app });
  const db = connect(url, { schema: app }) as any;
  for (const d of docs) {
    await db.doc_vectors.insert({
      id: d.id,
      embedding: fakeEmbed(`${d.title} ${d.body}`),
    });
  }
  const nearest = async (query: string, limit: number): Promise<string[]> => {
    const rows: Array<{ id: string }> = await db.doc_vectors.find({
      select: ["id"],
      orderBy: { embedding: vector.nearest(fakeEmbed(query), "cosine") },
      limit,
    });
    return rows.map((r) => r.id);
  };
  const alone: Engine = {
    name: "vector only (fake embedder)",
    search: (query, limit = K) => nearest(query, limit),
    close: async () => {
      await db.close();
      await harness.close();
    },
  };
  return {
    alone,
    hybrid: (lexical) => ({
      name: `hybrid: ${lexical.name} + vector (fake embedder)`,
      search: async (query, limit = K) =>
        fuse([
          await lexical.search(query, FUSE_DEPTH),
          await nearest(query, FUSE_DEPTH),
        ]).slice(0, limit),
      close: async () => {},
    }),
  };
}
