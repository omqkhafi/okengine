# Search quality

## `okengine/search` (2026-12-29)

`searchText({ title: "A", body: "B" })` as the column and `searchFor()` as the query. PostgreSQL 16, OKModel 0.12.4, Bun 1.5.0, 4 cores, one cloud container. Same 300 documents and 60 queries.

| queries      | nDCG@10 | recall@10 | MRR   | answered | no result |
| ------------ | ------- | --------- | ----- | -------- | --------- |
| all (60)     | 0.826   | 0.767     | 0.927 | 58/60    | 0         |
| Arabic (24)  | 0.761   | 0.610     | 0.896 | 22/24    | 0         |
| English (24) | 0.835   | 0.820     | 0.923 | 24/24    | 0         |
| mixed (12)   | 0.936   | 0.972     | 1.000 | 12/12    | 0         |

q11 and q16, two Arabic plurals, have no grade-2 answer in the top 10.

On 100k rows, through a flow with the app's login, column tenancy with one tenant and `limit` 20: p50 5.6 ms, p95 24 ms (180 samples, each a new input so the flow cache answers none of them; every query returned 20 rows). GIN index 13.4 MiB.

# Before the move

The measurements below chose the design. The `current` rows are the engine 0.24 shipped (`fx.store(db).search` on table maps). Its code is removed, so those rows cannot be run again.

## Search quality before the move to OKModel

Measured on PostgreSQL 16.16 with pgvector 0.6.0 (Ubuntu packages), OKModel 0.12.3, Bun 1.5.0, 4 cores and 15 GiB, one cloud container. 300 documents and 60 graded queries (24 Arabic, 24 English, 12 mixed) in [`testset/`](testset), committed before any engine ran.

### Worse than today

- **Quality, recommended setup:** no language is worse on average, and no single query scores below today's.
- **Speed, recommended setup:** p95 on 100k rows is 35 ms against 25 ms today. p50 is 6 ms against 19 ms. The two-column index and columns also take about twice the space.
- **A single `arabic` configuration with OKModel's default match is worse than today on English:** nDCG@10 0.240 against 0.538. With any-word matching it is 0.754, but q27 ("standing desks") and q30 ("refunds") still score below today, because `arabic` does not stem English.

### Recommendation

Generate **two `tsvector` columns** on a searchable table, one with `arabic` and one with `english`, title weight `A` and body weight `B`, each with a GIN index. **Match any word**, not all words. Rank each column with `relevance()` and fuse the two lists with OKE's reciprocal-rank fusion. Do not fold the text.

Reasons:

1. Matching mode matters far more than the configuration. Today's search and OKModel's default both require every word. That is why today's search returns nothing for 37 of 60 queries and scores 0.037 nDCG@10 on Arabic.
2. `arabic` alone stems no English (its `asciiword` tokens go to `arabic_stem`), and `english` alone stems no Arabic. Two columns get both: 0.772 Arabic and 0.838 English.
3. Folding gains on three queries (q03 alef maqsura, q14 hamza, q24 ta marbuta) and loses on two (q02, q50), because the stemmer treats a folded `ه` differently from `ة`. Overall it is slightly lower with two columns (0.811 against 0.825) and level with one (0.795 against 0.798).

The margin over a single `arabic` column is small overall (0.825 against 0.798, on 60 queries). It all comes from English. On mixed queries the single column is higher (0.936 against 0.905, on 12 queries). One column is half the size, one statement, and p95 28 ms against 35 ms.

What would change it:

- An app with only Arabic text should use `arabic` alone, and one with only English text `english` alone.
- If one column could stem both (a custom text search configuration mapping `asciiword` to `english_stem`), or one statement could rank across two columns, take that. Neither is expressible today, and neither was measured.
- If the p95 of any-word matching is too high on real data, keep two columns and try all words first, any word only when that returns too little. All words has p95 2 ms. This fallback was not measured.
- A larger test set graded by someone else. See the limits at the end.

### Quality

"Any word" joins the query words with `or`, which `websearch_to_tsquery` reads. "answered" counts queries with a grade-2 document in the top 10. "no result" counts queries that returned nothing. MRR counts the first document with grade 1 or 2. nDCG uses a gain of `2^grade - 1`.

#### All 60 queries

| engine                                                          | nDCG@10 | recall@10 | MRR   | answered | no result |
| --------------------------------------------------------------- | ------- | --------- | ----- | -------- | --------- |
| current                                                         | 0.300   | 0.216     | 0.383 | 22/60    | 37        |
| english                                                         | 0.300   | 0.216     | 0.383 | 22/60    | 37        |
| arabic                                                          | 0.400   | 0.284     | 0.483 | 29/60    | 31        |
| simple                                                          | 0.181   | 0.139     | 0.233 | 13/60    | 46        |
| simple+fold                                                     | 0.286   | 0.208     | 0.350 | 21/60    | 39        |
| arabic+fold                                                     | 0.371   | 0.258     | 0.450 | 27/60    | 33        |
| two: arabic, english                                            | 0.514   | 0.361     | 0.633 | 38/60    | 22        |
| two: arabic+fold, english                                       | 0.484   | 0.336     | 0.600 | 36/60    | 24        |
| english, any word                                               | 0.674   | 0.655     | 0.782 | 47/60    | 9         |
| arabic, any word                                                | 0.798   | 0.692     | 0.933 | 57/60    | 0         |
| simple, any word                                                | 0.643   | 0.581     | 0.779 | 46/60    | 9         |
| simple+fold, any word                                           | 0.771   | 0.645     | 0.933 | 55/60    | 0         |
| arabic+fold, any word                                           | 0.795   | 0.689     | 0.933 | 56/60    | 0         |
| two: arabic, english, any word                                  | 0.825   | 0.761     | 0.946 | 58/60    | 0         |
| two: arabic+fold, english, any word                             | 0.811   | 0.758     | 0.929 | 57/60    | 0         |
| vector only (fake embedder)                                     | 0.684   | 0.638     | 0.808 | 56/60    | 0         |
| hybrid: two: arabic, english + vector (fake embedder)           | 0.737   | 0.651     | 0.860 | 56/60    | 0         |
| hybrid: two: arabic, english, any word + vector (fake embedder) | 0.825   | 0.771     | 0.946 | 60/60    | 0         |

#### Arabic (24)

| engine                                                          | nDCG@10 | recall@10 | MRR   | answered | no result |
| --------------------------------------------------------------- | ------- | --------- | ----- | -------- | --------- |
| current                                                         | 0.037   | 0.033     | 0.083 | 1/24     | 22        |
| english                                                         | 0.037   | 0.033     | 0.083 | 1/24     | 22        |
| arabic                                                          | 0.441   | 0.291     | 0.542 | 13/24    | 11        |
| simple                                                          | 0.037   | 0.033     | 0.083 | 1/24     | 22        |
| simple+fold                                                     | 0.223   | 0.142     | 0.292 | 7/24     | 17        |
| arabic+fold                                                     | 0.368   | 0.227     | 0.458 | 11/24    | 13        |
| two: arabic, english                                            | 0.427   | 0.291     | 0.542 | 13/24    | 11        |
| two: arabic+fold, english                                       | 0.352   | 0.227     | 0.458 | 11/24    | 13        |
| english, any word                                               | 0.408   | 0.332     | 0.562 | 11/24    | 9         |
| arabic, any word                                                | 0.773   | 0.610     | 0.917 | 22/24    | 0         |
| simple, any word                                                | 0.408   | 0.332     | 0.562 | 11/24    | 9         |
| simple+fold, any word                                           | 0.704   | 0.493     | 0.917 | 20/24    | 0         |
| arabic+fold, any word                                           | 0.774   | 0.602     | 0.917 | 21/24    | 0         |
| two: arabic, english, any word                                  | 0.772   | 0.597     | 0.958 | 22/24    | 0         |
| two: arabic+fold, english, any word                             | 0.746   | 0.588     | 0.917 | 21/24    | 0         |
| vector only (fake embedder)                                     | 0.632   | 0.515     | 0.762 | 22/24    | 0         |
| hybrid: two: arabic, english + vector (fake embedder)           | 0.675   | 0.548     | 0.821 | 22/24    | 0         |
| hybrid: two: arabic, english, any word + vector (fake embedder) | 0.769   | 0.635     | 0.927 | 24/24    | 0         |

#### English (24)

| engine                                                          | nDCG@10 | recall@10 | MRR   | answered | no result |
| --------------------------------------------------------------- | ------- | --------- | ----- | -------- | --------- |
| current                                                         | 0.538   | 0.390     | 0.667 | 16/24    | 8         |
| english                                                         | 0.538   | 0.390     | 0.667 | 16/24    | 8         |
| arabic                                                          | 0.240   | 0.196     | 0.292 | 7/24     | 17        |
| simple                                                          | 0.240   | 0.196     | 0.292 | 7/24     | 17        |
| simple+fold                                                     | 0.240   | 0.196     | 0.292 | 7/24     | 17        |
| arabic+fold                                                     | 0.240   | 0.196     | 0.292 | 7/24     | 17        |
| two: arabic, english                                            | 0.538   | 0.390     | 0.667 | 16/24    | 8         |
| two: arabic+fold, english                                       | 0.538   | 0.390     | 0.667 | 16/24    | 8         |
| english, any word                                               | 0.834   | 0.820     | 0.923 | 24/24    | 0         |
| arabic, any word                                                | 0.754   | 0.633     | 0.917 | 23/24    | 0         |
| simple, any word                                                | 0.754   | 0.633     | 0.917 | 23/24    | 0         |
| simple+fold, any word                                           | 0.754   | 0.633     | 0.917 | 23/24    | 0         |
| arabic+fold, any word                                           | 0.754   | 0.633     | 0.917 | 23/24    | 0         |
| two: arabic, english, any word                                  | 0.838   | 0.820     | 0.927 | 24/24    | 0         |
| two: arabic+fold, english, any word                             | 0.838   | 0.820     | 0.927 | 24/24    | 0         |
| vector only (fake embedder)                                     | 0.669   | 0.657     | 0.831 | 23/24    | 0         |
| hybrid: two: arabic, english + vector (fake embedder)           | 0.726   | 0.657     | 0.872 | 23/24    | 0         |
| hybrid: two: arabic, english, any word + vector (fake embedder) | 0.833   | 0.806     | 0.958 | 24/24    | 0         |

#### Mixed (12)

| engine                                                          | nDCG@10 | recall@10 | MRR   | answered | no result |
| --------------------------------------------------------------- | ------- | --------- | ----- | -------- | --------- |
| current                                                         | 0.350   | 0.236     | 0.417 | 5/12     | 7         |
| english                                                         | 0.350   | 0.236     | 0.417 | 5/12     | 7         |
| arabic                                                          | 0.640   | 0.444     | 0.750 | 9/12     | 3         |
| simple                                                          | 0.350   | 0.236     | 0.417 | 5/12     | 7         |
| simple+fold                                                     | 0.503   | 0.361     | 0.583 | 7/12     | 5         |
| arabic+fold                                                     | 0.640   | 0.444     | 0.750 | 9/12     | 3         |
| two: arabic, english                                            | 0.640   | 0.444     | 0.750 | 9/12     | 3         |
| two: arabic+fold, english                                       | 0.640   | 0.444     | 0.750 | 9/12     | 3         |
| english, any word                                               | 0.889   | 0.972     | 0.938 | 12/12    | 0         |
| arabic, any word                                                | 0.936   | 0.972     | 1.000 | 12/12    | 0         |
| simple, any word                                                | 0.889   | 0.972     | 0.938 | 12/12    | 0         |
| simple+fold, any word                                           | 0.936   | 0.972     | 1.000 | 12/12    | 0         |
| arabic+fold, any word                                           | 0.919   | 0.972     | 1.000 | 12/12    | 0         |
| two: arabic, english, any word                                  | 0.905   | 0.972     | 0.958 | 12/12    | 0         |
| two: arabic+fold, english, any word                             | 0.888   | 0.972     | 0.958 | 12/12    | 0         |
| vector only (fake embedder)                                     | 0.818   | 0.847     | 0.854 | 11/12    | 0         |
| hybrid: two: arabic, english + vector (fake embedder)           | 0.882   | 0.847     | 0.917 | 11/12    | 0         |
| hybrid: two: arabic, english, any word + vector (fake embedder) | 0.921   | 0.972     | 0.958 | 12/12    | 0         |

`two: arabic, english` (no folding) was added after the first run, to separate the effect of two columns from the effect of folding. No grade was changed after results were seen.

#### Queries each engine loses

| engine                                                          | no 2-grade answer in the top 10                                                                                                                                                             | scores below today                      |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| current                                                         | q01 q02 q03 q04 q05 q06 q08 q09 q10 q11 q12 q13 q14 q15 q16 q17 q18 q19 q20 q21 q22 q23 q24 q28 q32 q33 q35 q39 q40 q41 q46 q50 q54 q55 q56 q57 q58 q59                                     | none                                    |
| english                                                         | q01 q02 q03 q04 q05 q06 q08 q09 q10 q11 q12 q13 q14 q15 q16 q17 q18 q19 q20 q21 q22 q23 q24 q28 q32 q33 q35 q39 q40 q41 q46 q50 q54 q55 q56 q57 q58 q59                                     | none                                    |
| arabic                                                          | q02 q03 q04 q05 q11 q12 q16 q17 q19 q20 q24 q25 q27 q28 q29 q31 q32 q33 q35 q38 q39 q40 q41 q43 q44 q45 q46 q48 q50 q54 q55                                                                 | q25 q27 q29 q30 q31 q38 q43 q44 q45 q48 |
| simple                                                          | q01 q02 q03 q04 q05 q06 q08 q09 q10 q11 q12 q13 q14 q15 q16 q17 q18 q19 q20 q21 q22 q23 q24 q25 q27 q28 q29 q31 q32 q33 q35 q38 q39 q40 q41 q43 q44 q45 q46 q48 q50 q54 q55 q56 q57 q58 q59 | q25 q27 q29 q30 q31 q38 q43 q44 q45 q48 |
| simple+fold                                                     | q02 q03 q04 q05 q09 q10 q11 q12 q14 q15 q16 q17 q18 q19 q20 q22 q23 q25 q27 q28 q29 q31 q32 q33 q35 q38 q39 q40 q41 q43 q44 q45 q46 q48 q50 q54 q55 q56 q57                                 | q25 q27 q29 q30 q31 q38 q43 q44 q45 q48 |
| arabic+fold                                                     | q02 q04 q05 q09 q10 q11 q12 q14 q16 q17 q18 q19 q20 q25 q27 q28 q29 q31 q32 q33 q35 q38 q39 q40 q41 q43 q44 q45 q46 q48 q50 q54 q55                                                         | q25 q27 q29 q30 q31 q38 q43 q44 q45 q48 |
| two: arabic, english                                            | q02 q03 q04 q05 q11 q12 q16 q17 q19 q20 q24 q28 q32 q33 q35 q39 q40 q41 q46 q50 q54 q55                                                                                                     | none                                    |
| two: arabic+fold, english                                       | q02 q04 q05 q09 q10 q11 q12 q14 q16 q17 q18 q19 q20 q28 q32 q33 q35 q39 q40 q41 q46 q50 q54 q55                                                                                             | none                                    |
| english, any word                                               | q01 q02 q05 q08 q09 q11 q12 q14 q15 q16 q19 q21 q22                                                                                                                                         | none                                    |
| arabic, any word                                                | q11 q16 q39                                                                                                                                                                                 | q27 q30                                 |
| simple, any word                                                | q01 q02 q05 q08 q09 q11 q12 q14 q15 q16 q19 q21 q22 q39                                                                                                                                     | q27 q30                                 |
| simple+fold, any word                                           | q02 q05 q11 q16 q39                                                                                                                                                                         | q27 q30                                 |
| arabic+fold, any word                                           | q02 q11 q16 q39                                                                                                                                                                             | q27 q30                                 |
| two: arabic, english, any word                                  | q11 q16                                                                                                                                                                                     | none                                    |
| two: arabic+fold, english, any word                             | q02 q11 q16                                                                                                                                                                                 | none                                    |
| vector only (fake embedder)                                     | q05 q20 q39 q55                                                                                                                                                                             | q07 q26 q27 q29 q30 q45 q47             |
| hybrid: two: arabic, english + vector (fake embedder)           | q05 q20 q39 q55                                                                                                                                                                             | q27                                     |
| hybrid: two: arabic, english, any word + vector (fake embedder) | none                                                                                                                                                                                        | q27 q45                                 |

The query texts are in [`testset/queries.psv`](testset/queries.psv). The two the recommendation still misses are Arabic plurals. PostgreSQL's `arabic_stem` gives `اجتماعات` → `اجتماعا` but `اجتماع` → `اجتماع`, and `صلاحيات` → `صلاحيا` but `الصلاحيات` → `صلاح`. It also keeps stop words such as `في` and `من`.

### Hybrid: plumbing only

The vector half uses a fake embedder (hashed character trigrams, 64 dimensions, [`embed.ts`](embed.ts)). It shows that an OKModel `nearest()` list and a `relevance()` list fuse through `fuseRrf`. **It says nothing about the quality of any embedding model**, so the hybrid and vector-only rows are not evidence for or against hybrid search. HNSW is approximate and built as rows arrive, so the vector-only row can move in the third decimal between runs.

### 100k rows

60 queries, 3 timed passes after a warm-up, `limit` 10, one client on the same machine. "build" is the time to turn search on for loaded rows: for today's engine, what `oke db search-backfill` runs; for OKModel, adding the generated columns and indexes with the DDL OKModel itself emitted.

| engine                              | p50     | p95     | GIN index | added to the table | statistics tables | build  |
| ----------------------------------- | ------- | ------- | --------- | ------------------ | ----------------- | ------ |
| current                             | 18.6 ms | 25.3 ms | 10.1 MiB  | 32.9 MiB           | 4.1 MiB           | 15.0 s |
| two: arabic, english, any word      | 6.0 ms  | 35.2 ms | 21.2 MiB  | 68.0 MiB           | none              | 6.5 s  |
| two: arabic+fold, english, any word | 5.4 ms  | 31.9 ms | 21.2 MiB  | 68.0 MiB           | none              | 8.7 s  |
| arabic, any word                    | 5.0 ms  | 28.4 ms | 10.7 MiB  | 34.0 MiB           | none              | 3.7 s  |
| two: arabic, english                | 0.8 ms  | 2.4 ms  | 21.2 MiB  | 68.0 MiB           | none              | 6.6 s  |

- Today's engine reads at most 50 candidate rows with no `ORDER BY` and ranks only those. 13 of the 60 queries match more than 50 of the 100k rows, so their results come from an arbitrary subset. The 300-document scores above do not show this.
- It also loads every row of `oke_search_df` for the table on each query (45,652 terms here).
- The rows are recombined from the 300 documents, so each word matches far more rows than in real data. This inflates the cost of any-word matching.

### HNSW, 100k vectors

768 dimensions, unit vectors around 1,000 random centres, 200 queries. The index is the one OKModel declares (`hnsw (embedding vector_cosine_ops)`, so `m` 16 and `ef_construction` 64).

- Build: 64 s (`maintenance_work_mem` 2 GB).
- Size: 390.6 MiB of index on a 400.1 MiB table.

| scan                  | recall@10 | p50    | p95    |
| --------------------- | --------- | ------ | ------ |
| exact                 | 1.000     | 294 ms | 308 ms |
| HNSW, `ef_search` 40  | 0.945     | 0.8 ms | 1.3 ms |
| HNSW, `ef_search` 100 | 0.995     | 1.2 ms | 1.9 ms |
| HNSW, `ef_search` 200 | 1.000     | 2.8 ms | 3.5 ms |

Real embeddings cluster differently, so read the recall as the behaviour of the index, not as a promise.

### What OKModel 0.12.3 cannot express

1. **A generated column that calls a declared SQL function.** With `fn("p_norm", { volatility: "immutable", ... })` in `schema({ functions })`, `okm generate` stops with `OKM1848: function p_norm(text) does not exist (SQLSTATE 42883)`, also when an earlier migration already created the function. `testing()` fails with the same SQLSTATE. So "`simple` or `arabic` over a text normalised by an immutable SQL function" is **not expressible**. The `+fold` rows are a substitute: the same fold written inline with `regexp_replace` and `translate` ([`fold.ts`](fold.ts)), with the query folded in TypeScript.
2. **Applying a SQL function to the query text.** `matches()` and `relevance()` take a string.
3. **Ranking by two vectors or two configurations.** `relevance()` takes one column and one `language`. `orderBy` with two keys sorts by the first and then the second. It cannot add them or take the larger. The two-column rows therefore send two statements and fuse the ids in OKE.
4. **A text search configuration.** I found no declaration for one in the package docs or exports.
5. **Any-word matching.** `match` is `natural`, `all-words`, `phrase` or `advanced`. The only way found is to write `or` into a `natural` query, which OKE would have to do with the user's text (a leading `-` or a quote keeps its `websearch_to_tsquery` meaning).

### Limits

- One author (Claude) wrote the documents, the queries and the grades, and no native reviewer checked them.
- 60 queries. Differences of a few hundredths are noise.
- Topics are distinct by design, so there are few near-miss documents. Real corpora are harder.
- No query expects an Arabic query to find an English document about the same thing. Lexical search cannot do that.
- Today's engine was called through `createSqlStoreHandle(...).search()`, the method `fx.store(db).search` calls, not through an HTTP app.

### Run it

Needs PostgreSQL 16 with pgvector and a login that can create databases. It makes its own databases and drops them. It does not run in PR CI.

```bash
export OKE_TEST_POSTGRES_URL=postgres://postgres:…@localhost:5432/postgres
bun test src/bench/search-relevance            # metric and test-set checks
bun src/bench/search-relevance/quality.ts      # the quality tables
bun src/bench/search-relevance/scale.ts        # 100k rows and 100k vectors
```

`quality.ts` compares `okengine/search` with OKModel variants; `scale.ts` measures it first.

The server needs `max_connections` of about 400 for `quality.ts`.
