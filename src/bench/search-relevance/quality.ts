/**
 * Ranking quality of every engine on the committed test set.
 *
 *   OKE_TEST_POSTGRES_URL=postgres://… bun src/bench/search-relevance/quality.ts
 *
 * Writes `src/bench/results/search-relevance-quality.json` (gitignored) and prints the tables.
 */
import { join } from "node:path";

import {
  openSearch,
  openVariant,
  openVector,
  VARIANTS,
  anyWordOf,
  type Engine,
} from "./engines.ts";
import { fold, foldSql } from "./fold.ts";
import { mean, ndcg, recall, reciprocalRank } from "./metrics.ts";
import { dropDatabases, freshDatabase } from "./server.ts";
import { loadDocuments, loadQueries, type Group } from "./testset.ts";

const docs = loadDocuments();
const queries = loadQueries();
const GROUPS = ["all", "ar", "en", "mixed"] as const;

/** The SQL fold and the query fold must be the same function. */
async function checkFold(url: string): Promise<void> {
  const db = new Bun.SQL(url);
  for (const text of [
    ...docs.flatMap((d) => [d.title, d.body]),
    ...queries.map((q) => q.text),
  ]) {
    const [row] = await db.unsafe(`select ${foldSql("$1::text")} as folded`, [
      text,
    ]);
    if (row.folded !== fold(text))
      throw new Error(`fold differs between SQL and TS: ${text}`);
  }
  await db.close();
}

interface QueryResult {
  readonly id: string;
  readonly group: Group;
  readonly ndcg: number;
  readonly recall: number;
  readonly rr: number;
  readonly answered: boolean;
  readonly returned: number;
  readonly ranked: readonly string[];
}

async function measure(engine: Engine) {
  const perQuery: QueryResult[] = [];
  for (const q of queries) {
    const ranked = await engine.search(q.text);
    perQuery.push({
      id: q.id,
      group: q.group,
      ndcg: ndcg(ranked, q.grades),
      recall: recall(ranked, q.grades),
      rr: reciprocalRank(ranked, q.grades),
      answered: ranked.some((id) => q.grades.get(id) === 2),
      returned: ranked.length,
      ranked,
    });
  }
  const groups = Object.fromEntries(
    GROUPS.map((g: "all" | Group) => {
      const rows = perQuery.filter((r) => g === "all" || r.group === g);
      return [
        g,
        {
          queries: rows.length,
          ndcg: mean(rows.map((r) => r.ndcg)),
          recall: mean(rows.map((r) => r.recall)),
          mrr: mean(rows.map((r) => r.rr)),
          answered: rows.filter((r) => r.answered).length,
          empty: rows.filter((r) => r.returned === 0).length,
        },
      ];
    }),
  );
  return { name: engine.name, groups, perQuery };
}

const results: Array<Awaited<ReturnType<typeof measure>>> = [];
const engines: Engine[] = [];
try {
  await checkFold(await freshDatabase("fold"));

  const search = await openSearch(await freshDatabase("search"), docs);
  engines.push(search);
  results.push(await measure(search));

  // Every variant twice: all words (OKModel's default), then any word.
  const opened = new Map<string, Engine>();
  for (const variant of [...VARIANTS, ...VARIANTS.map(anyWordOf)]) {
    const engine = await openVariant(
      await freshDatabase("variant"),
      variant,
      docs,
    );
    engines.push(engine);
    opened.set(variant.name, engine);
    results.push(await measure(engine));
  }

  // The best of each matching mode by overall nDCG@10, fused with the vectors.
  const bestOf = (any: boolean): Engine =>
    opened.get(
      results
        .filter(
          (r) => opened.has(r.name) && r.name.endsWith(", any word") === any,
        )
        .toSorted((a, b) => b.groups["all"]!.ndcg - a.groups["all"]!.ndcg)[0]!
        .name,
    )!;

  const vectorEngines = await openVector(await freshDatabase("vector"), docs);
  engines.push(vectorEngines.alone);
  results.push(await measure(vectorEngines.alone));
  for (const lexical of [bestOf(false), bestOf(true)]) {
    results.push(await measure(vectorEngines.hybrid(lexical)));
  }
} finally {
  for (const engine of engines) await engine.close();
  await dropDatabases();
}

await Bun.write(
  join(import.meta.dir, "..", "results", "search-relevance-quality.json"),
  `${JSON.stringify(results, null, 2)}\n`,
);

for (const group of GROUPS) {
  console.log(
    `\n## ${group}\n| engine | nDCG@10 | recall@10 | MRR | answered | empty |`,
  );
  console.log("|---|---|---|---|---|---|");
  for (const r of results) {
    const g = r.groups[group]!;
    console.log(
      `| ${r.name} | ${g.ndcg.toFixed(3)} | ${g.recall.toFixed(3)} | ${g.mrr.toFixed(3)} | ${g.answered}/${g.queries} | ${g.empty} |`,
    );
  }
}
const shipped = results[0]!;
console.log("\n## queries");
for (const r of results) {
  const missed = r.perQuery.filter((q) => !q.answered).map((q) => q.id);
  const worse = r.perQuery
    .filter((q, i) => q.ndcg < shipped.perQuery[i]!.ndcg - 1e-9)
    .map((q) => q.id);
  console.log(
    `- ${r.name}\n  no answer: ${missed.join(" ")}\n  worse than okengine/search: ${worse.join(" ")}`,
  );
}
