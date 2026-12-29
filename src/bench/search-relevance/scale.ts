/**
 * Query time, index size and build time on 100k rows, and HNSW build time and
 * recall on 100k vectors. Real PostgreSQL only.
 *
 *   OKE_TEST_POSTGRES_URL=postgres://… bun src/bench/search-relevance/scale.ts
 *
 * Writes `src/bench/results/search-relevance-scale.json` (gitignored).
 */
import { join } from "node:path";
import { schema, t, table } from "okmodel/pg";
import { open } from "okmodel/pg/bun";
import { pgvector } from "okmodel/pg/pgvector";
import { testing } from "okmodel/testing";

import {
  VARIANTS,
  anyWordOf,
  applyEngineTables,
  backfillCurrent,
  currentEngine,
  variantEngine,
  variantSchema,
  type Engine,
  type Variant,
} from "./engines.ts";
import { dropDatabases, freshDatabase } from "./server.ts";
import { loadDocuments, loadQueries, type Doc } from "./testset.ts";
import { percentile } from "../lib/report.ts";

const ROWS = 100_000;
const BATCH = 2_000;
const PASSES = 3;
const DIMS = 768;
const CENTERS = 1_000;
const VECTOR_QUERIES = 200;

/** mulberry32: the same stream on every machine. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** 100k documents recombined from the test set's titles and sentences. */
function corpus(): Doc[] {
  const random = prng(1);
  const byLanguage = ["a", "e", "m"].map((prefix) =>
    loadDocuments().filter((d) => d.id.startsWith(prefix)),
  );
  return Array.from({ length: ROWS }, (_, i) => {
    const x = random();
    const pool = byLanguage[x < 0.4 ? 0 : x < 0.8 ? 1 : 2]!;
    const pick = () => pool[Math.floor(random() * pool.length)]!;
    return {
      id: `d${String(i).padStart(7, "0")}`,
      title: pick().title,
      body: `${pick().body} ${pick().body} #${Math.floor(random() * 50_000)}`,
    };
  });
}

async function load(db: Bun.SQL, docs: readonly Doc[]): Promise<void> {
  for (let at = 0; at < docs.length; at += BATCH) {
    await db.unsafe(
      "insert into docs (id, title, body) select * from json_to_recordset($1::text::json) as r(id text, title text, body text)",
      [JSON.stringify(docs.slice(at, at + BATCH))],
    );
  }
}

async function tableBytes(db: Bun.SQL, name: string): Promise<number> {
  const [row] = await db.unsafe(`select pg_table_size('${name}')::float8 as n`);
  return row.n;
}

async function seconds(run: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await run();
  return (performance.now() - t0) / 1000;
}

async function latency(engine: Engine) {
  const queries = loadQueries();
  for (const q of queries) await engine.search(q.text);
  const samples: number[] = [];
  const byGroup = new Map<string, number[]>();
  for (let pass = 0; pass < PASSES; pass++) {
    for (const q of queries) {
      const t0 = performance.now();
      await engine.search(q.text);
      const ms = performance.now() - t0;
      samples.push(ms);
      byGroup.set(q.group, [...(byGroup.get(q.group) ?? []), ms]);
    }
  }
  return {
    samples: samples.length,
    p50Ms: percentile(samples, 50),
    p95Ms: percentile(samples, 95),
    p95ByGroup: Object.fromEntries([...byGroup].map(([g, s]) => [g, percentile(s, 95)])),
  };
}

async function measureCurrent(docs: readonly Doc[]) {
  const url = await freshDatabase("scale");
  await applyEngineTables(url);
  const db = new Bun.SQL(url, { max: 1 });
  await db`create table docs (id text primary key, title text not null, body text not null)`;
  await load(db, docs);
  await db.unsafe("vacuum analyze docs");
  const before = await tableBytes(db, "docs");
  const buildSeconds = await seconds(() => backfillCurrent(url));
  await db.unsafe("vacuum analyze");
  const [sizes] = await db.unsafe(`select
    pg_relation_size('docs___oke_tsv_gin')::float8 as index_bytes,
    (pg_total_relation_size('oke.oke_search_df') + pg_total_relation_size('oke.oke_search_stats'))::float8 as stats_bytes,
    (select count(*) from oke.oke_search_df)::float8 as terms`);
  const columnBytes = (await tableBytes(db, "docs")) - before;

  // How often the 50-row candidate cap (no ORDER BY) drops matching rows.
  let capped = 0;
  for (const q of loadQueries()) {
    const [row] = await db.unsafe(
      "select count(*)::float8 as n from docs where __oke_tsv @@ plainto_tsquery('english', $1)",
      [q.text],
    );
    if (row.n > 50) capped++;
  }
  await db.close();
  const engine = await currentEngine(url);
  const result = {
    name: "current",
    buildSeconds,
    indexBytes: sizes.index_bytes,
    columnBytes,
    statsBytes: sizes.stats_bytes,
    terms: sizes.terms,
    queriesOverCandidateCap: capped,
    ...(await latency(engine)),
  };
  await engine.close();
  return result;
}

async function measureVariant(variant: Variant, docs: readonly Doc[]) {
  const url = await freshDatabase("scale");
  // Apply OKModel's catalog, keep its DDL, and take the search columns off again
  // so that adding them to 100k loaded rows can be timed.
  await testing(open({ url }), { schema: variantSchema(variant) });
  const db = new Bun.SQL(url, { max: 1 });
  const columns: Array<{ name: string; expression: string }> = await db.unsafe(
    `select a.attname as name, pg_get_expr(d.adbin, d.adrelid) as expression
     from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = 'docs'::regclass and a.attgenerated = 's'`,
  );
  const indexes: Array<{ name: string; ddl: string }> = await db.unsafe(
    "select indexname as name, indexdef as ddl from pg_indexes where tablename = 'docs' and indexdef like '%gin%'",
  );
  if (columns.length === 0 || indexes.length !== columns.length) {
    throw new Error(`${variant.name}: expected one generated column and one GIN index each`);
  }
  for (const c of columns) await db.unsafe(`alter table docs drop column ${c.name}`);
  await load(db, docs);
  await db.unsafe("vacuum analyze docs");
  const before = await tableBytes(db, "docs");
  const buildSeconds = await seconds(async () => {
    await db.unsafe(
      `alter table docs ${columns.map((c) => `add column ${c.name} tsvector generated always as (${c.expression}) stored not null`).join(", ")}`,
    );
    for (const i of indexes) await db.unsafe(i.ddl);
  });
  await db.unsafe("vacuum analyze docs");
  let indexBytes = 0;
  for (const i of indexes) {
    const [row] = await db.unsafe(`select pg_relation_size('${i.name}')::float8 as n`);
    indexBytes += row.n;
  }
  const columnBytes = (await tableBytes(db, "docs")) - before;
  await db.close();
  const engine = variantEngine(url, variant);
  const result = {
    name: variant.name,
    buildSeconds,
    indexBytes,
    columnBytes,
    statsBytes: 0,
    ...(await latency(engine)),
  };
  await engine.close();
  return result;
}

/** Unit vectors around 1,000 random centres. Uniform noise would be the worst case for HNSW. */
function vectorSource(seed: number): () => number[] {
  const random = prng(seed);
  const gauss = (r: () => number) =>
    Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
  const centre = prng(99);
  const centres = Array.from({ length: CENTERS }, () =>
    Array.from({ length: DIMS }, () => gauss(centre)),
  );
  return () => {
    const c = centres[Math.floor(random() * CENTERS)]!;
    const v = c.map((x) => x + 0.6 * gauss(random));
    const norm = Math.hypot(...v);
    return v.map((x) => Math.round((x / norm) * 1e6) / 1e6);
  };
}

async function measureHnsw() {
  const url = await freshDatabase("hnsw");
  const vector = pgvector();
  const items = table(
    "items",
    { id: t.integer(), embedding: vector.vector(DIMS) },
    { indexes: (c) => [vector.hnsw(c.embedding, { metric: "cosine" })] },
  );
  await testing(open({ url }), { schema: schema({ tables: [items], extensions: [vector] }) });
  const db = new Bun.SQL(url, { max: 1 });
  const [index] = await db.unsafe(
    "select indexname as name, indexdef as ddl from pg_indexes where indexdef like '%hnsw%'",
  );
  await db.unsafe(`drop index ${index.name}`);
  const next = vectorSource(2);
  for (let at = 0; at < ROWS; at += BATCH) {
    const rows = Array.from({ length: BATCH }, (_, i) => ({
      id: at + i,
      embedding: `[${next().join(",")}]`,
    }));
    await db.unsafe(
      "insert into items (id, embedding) select id, embedding::vector from json_to_recordset($1::text::json) as r(id int, embedding text)",
      [JSON.stringify(rows)],
    );
  }
  await db.unsafe("vacuum analyze items");
  const buildSeconds = await seconds(() => db.unsafe(index.ddl));
  const [sizes] = await db.unsafe(
    `select pg_relation_size('${index.name}')::float8 as index_bytes, pg_table_size('items')::float8 as table_bytes`,
  );

  const query = vectorSource(3);
  const queries = Array.from({ length: VECTOR_QUERIES }, () => `[${query().join(",")}]`);
  const top = async (sql: string, q: string) => {
    const t0 = performance.now();
    const rows: Array<{ id: number }> = await db.unsafe(sql, [q]);
    return { ids: rows.map((r) => r.id), ms: performance.now() - t0 };
  };
  // `+ 0` hides the operator from the index: an exact scan.
  const exactSql = "select id from items order by (embedding <=> $1::vector) + 0 limit 10";
  const approxSql = "select id from items order by embedding <=> $1::vector limit 10";
  const exact: Array<{ ids: number[]; ms: number }> = [];
  for (const q of queries) exact.push(await top(exactSql, q));
  const [plan] = await db.unsafe(`explain (format json) ${approxSql}`, [queries[0]]);
  if (!JSON.stringify(plan).includes(index.name)) throw new Error("the HNSW index is not used");

  const search = [];
  for (const efSearch of [40, 100, 200]) {
    await db.unsafe(`set hnsw.ef_search = ${efSearch}`);
    let found = 0;
    const ms: number[] = [];
    for (const [i, q] of queries.entries()) {
      const approx = await top(approxSql, q);
      ms.push(approx.ms);
      found += approx.ids.filter((id) => exact[i]!.ids.includes(id)).length;
    }
    search.push({
      efSearch,
      recallAt10: found / (VECTOR_QUERIES * 10),
      p50Ms: percentile(ms, 50),
      p95Ms: percentile(ms, 95),
    });
  }
  await db.close();
  const exactMs = exact.map((e) => e.ms);
  return {
    rows: ROWS,
    dims: DIMS,
    ddl: index.ddl,
    buildSeconds,
    indexBytes: sizes.index_bytes,
    tableBytes: sizes.table_bytes,
    exactP50Ms: percentile(exactMs, 50),
    exactP95Ms: percentile(exactMs, 95),
    search,
  };
}

const out = join(import.meta.dir, "..", "results", "search-relevance-scale.json");
try {
  const docs = corpus();
  const lexical: object[] = [await measureCurrent(docs)];
  console.log(lexical.at(-1));
  for (const name of ["two: arabic, english", "two: arabic+fold, english", "arabic"]) {
    lexical.push(await measureVariant(anyWordOf(VARIANTS.find((v) => v.name === name)!), docs));
    console.log(lexical.at(-1));
  }
  // The default all-words match, to price what any-word matching costs.
  lexical.push(
    await measureVariant(
      VARIANTS.find((v) => v.name === "two: arabic, english")!,
      docs,
    ),
  );
  console.log(lexical.at(-1));
  const hnsw = await measureHnsw();
  console.log(hnsw);
  await Bun.write(out, `${JSON.stringify({ lexical, hnsw }, null, 2)}\n`);
} finally {
  await dropDatabases();
}
