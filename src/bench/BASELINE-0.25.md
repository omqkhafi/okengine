# Benchmark baseline before the 0.24 SQL path is removed

One run of the benches in this directory on `dev` at `09f0a32` ("journal, signals, clock and idempotency on OKModel (#42)"), taken while engine state still runs on OKModel **beside** the 0.24 implementations, so both can be measured in one session on one database server. The numbers back the release statement ("faster, lighter") and catch regressions. **They are not limits.** Nothing here changed engine code, and a bench that showed the legacy path misbehaving is reported under [Findings](#findings), not fixed.

## Machine and method

|                    |                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine            | Intel Xeon @ 2.10 GHz, 4 vCPU, 16 GB RAM, Linux 6.18 x86_64 (cloud microVM, shared host)                                                                                                                                                                                                                                                 |
| Runtime            | Bun 1.4.4 (`engines.bun` asks for ≥ 1.4.5; the sandbox had 1.4.4), okmodel 0.11.1, Docker 29.9.3                                                                                                                                                                                                                                         |
| Database           | one PostgreSQL 16.16 container (`postgres:16`, host network, default settings, `max_connections=300`), on the same machine as Bun                                                                                                                                                                                                        |
| Not the keel stack | The existing groups expect `examples/keel` (PostgreSQL behind pgdog on :24850, Redis, Mailpit). This run used the plain container above instead: no pgdog, no connection pooler between Bun and PostgreSQL. Numbers are therefore not comparable with `REPORT.md` (Apple M4, pgdog).                                                     |
| Redis              | not running. The Redis container did not start in this sandbox. The one group that boots `load-app` (G3b) ran anyway and its path is the in-process memory signal driver, which does not use Redis.                                                                                                                                      |
| Same tables        | Legacy and OKModel read and write the **same physical tables**: the legacy stores run their DDL first, then the OKModel client connects with no DDL (the arrangement `src/engine-state/compat-0-24.test.ts` proves; the OKModel tables reproduce the 0.24 DDL column for column). The comparison isolates the code path, not the schema. |
| Alternation        | Arms alternate run by run (legacy first on even runs, OKModel first on odd ones), so drift lands on both. One discarded warm-up run per arm.                                                                                                                                                                                             |
| Sample             | A figure is the **median of 10 runs** of a short run (`runs × ops` is in every table). Throughput groups use the size of the existing bench (KV 2,000 ops; signals 200 messages; CRUD 2,000 ops). p99 is pooled over every op of the 10 runs.                                                                                            |
| Shape              | One operation at a time, one connection in use. These are per-call latencies, **not** throughput under concurrency.                                                                                                                                                                                                                      |
| Isolation          | Each bench file gets its own database (`isolatedPostgres`), dropped after. Benches ran one at a time; nothing else ran on the machine, except where noted.                                                                                                                                                                               |
| Artifacts          | One JSON per run in `results/` (gitignored). Reproduce: `OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://… bun test ./src/bench/<file> --timeout 900000`.                                                                                                                                                                                   |

**Ratio** below is OKModel ÷ legacy time per operation: above 1 means OKModel is slower, below 1 faster.

## Engine state, legacy against OKModel (`g18-engine-state-pair`)

| Phase                             | runs × ops | Legacy ms/op (ops/s) | OKModel ms/op (ops/s) | Ratio    | p99 legacy / OKModel ms |
| --------------------------------- | ---------- | -------------------- | --------------------- | -------- | ----------------------- |
| KV set                            | 10 × 2000  | 0.566 (1,766)        | 0.863 (1,160)         | ×1.52    | 1.65 / 2.19             |
| KV get, hit                       | 10 × 2000  | 0.077 (12,919)       | 0.153 (6,549)         | ×1.97    | 0.17 / 0.42             |
| KV get, miss                      | 10 × 2000  | 0.075 (13,357)       | 0.163 (6,120)         | ×2.18    | 0.18 / 0.52             |
| KV delete                         | 10 × 2000  | 0.374 (2,672)        | 0.626 (1,597)         | ×1.67    | 1.04 / 1.50             |
| Runs append                       | 10 × 200   | 0.424 (2,359)        | 0.634 (1,578)         | ×1.49    | 0.97 / 1.52             |
| Runs query (`count(*)`) †         | 10 × 10    | 0.641 (1,561)        | **622.8** (1.6)       | **×972** | 1.36 / 824              |
| Journal put (new run)             | 10 × 200   | 0.412 (2,427)        | 1.146 (873)           | ×2.78    | 0.94 / 3.01             |
| Journal claim (lease take-over)   | 10 × 200   | 1.009 (991)          | 1.563 (640)           | ×1.55    | 3.07 / 3.73             |
| Journal append entry              | 10 × 200   | 0.523 (1,911)        | 1.702 (588)           | ×3.25    | 1.42 / 3.45             |
| Journal update entry              | 10 × 200   | 0.483 (2,069)        | 1.573 (636)           | ×3.25    | 1.02 / 3.47             |
| Journal put, fenced               | 10 × 200   | 0.433 (2,308)        | 1.327 (753)           | ×3.06    | 1.53 / 3.22             |
| Cron lease claim, won             | 10 × 200   | 0.964 (1,038)        | 1.402 (714)           | ×1.45    | 2.78 / 3.49             |
| Cron lease claim, held by another | 10 × 200   | 0.297 (3,362)        | 0.605 (1,654)         | ×2.03    | 0.99 / 2.00             |
| Idempotency claim                 | 10 × 200   | 0.679 (1,472)        | 1.443 (693)           | ×2.12    | 1.94 / 3.43             |
| Idempotency complete              | 10 × 200   | 0.443 (2,258)        | 1.246 (803)           | ×2.81    | 1.03 / 3.69             |
| Idempotency replay                | 10 × 200   | 0.241 (4,145)        | 0.983 (1,018)         | ×4.07    | 0.60 / 2.83             |
| Channel ledger, burst + flush ‡   | 10 × 200   | 0.491 (2,036)        | 1.261 (793)           | ×2.57    | –                       |
| Channel ledger, open ‡            | 10 × 5     | 11.44 (87)           | 15.86 (63)            | ×1.39    | –                       |

† The two paths answer different dialects. The 0.24 driver forwards the SQL to `oke_runs`; the OKModel store loads every stored event and runs the Console `FROM runs` dialect over them in DuckDB (`src/engine-state/runs.ts`). Both returned the same count (4,400 rows: both arms append into the one table, 2,200 each). The OKModel cost therefore grows with the table; one table size was measured.

‡ The ledger group was re-run alone because a `git commit`/`git push` overlapped the last seconds of the full run. First sample from the full run: burst 0.767 vs 1.407 ms/op (×1.84), open 15.84 vs 19.61 ms (×1.24). The two samples differ more than the others do; read the ledger rows as roughly ×1.2–2.6.

## Signals, legacy against OKModel (`g18-signal-pair`)

`emit` then explicit `drain()` (Bun.SQL has no LISTEN, so the boot loop polls; cross-process wakeup is not measured). Each arm declares its own signal names so one bus never claims the other's rows.

| Phase                                     | runs × deliveries | Legacy ms/delivery (per s) | OKModel ms/delivery (per s) | Ratio                      |
| ----------------------------------------- | ----------------- | -------------------------- | --------------------------- | -------------------------- |
| `once`, publish to deliver, one message   | 10 × 200          | 7.44 (134)                 | 16.01 (63)                  | ×2.15 (p99 13.2 / 27.1 ms) |
| `once`, 200 messages, 1 consumer          | 10 × 200          | 4.93 (203)                 | 7.60 (132)                  | ×1.54                      |
| `once`, 2 consumers                       | 10 × 200          | 4.20 (238)                 | 6.93 (144)                  | ×1.65                      |
| `once`, 4 consumers                       | 10 × 200          | 4.81 (208)                 | 7.61 (131)                  | ×1.58                      |
| `once`, 8 consumers                       | 10 × 200          | 19.86 (50)                 | 8.70 (115)                  | ×0.44                      |
| `once`, 16 consumers                      | 10 × 200          | 21.29 (47)                 | 10.27 (97)                  | ×0.48                      |
| `broadcast`, 10 subscribers × 20 messages | 10 × 200          | 0.129 (7,737)              | 0.612 (1,634)               | ×4.74                      |
| `broadcast`, 50 subscribers               | 10 × 1000         | 0.028 (36,000)             | 0.207 (4,825)               | ×7.46                      |
| `broadcast`, 200 subscribers              | 10 × 4000         | 0.010 (102,517)            | 0.095 (10,549)              | ×9.67                      |

A second sample of the `once` sweep (run alone, afterwards): legacy 2.66 / 3.06 / 3.50 / 10.35 / 17.22 ms at 1 / 2 / 4 / 8 / 16 consumers, OKModel 5.33 / 5.45 / 6.35 / 7.15 / 8.46 ms. The shape repeats; the absolute values at 1–4 consumers moved by up to 1.8×, so treat them as indicative.

## Store CRUD (`g08-store-sql` against `g19-okmodel-store-crud`)

Same table shape and DDL (`id TEXT PRIMARY KEY, n BIGINT, at BIGINT`), 2,000 rows per phase, one op at a time. The 0.24 numbers are the existing store SQL bench through `createSqlStoreHandle` (it now also times selects); the OKModel numbers are a bare OKModel client, the floor a later step compares `fx.store` against. **Median of 5 alternating rounds** of each file (the two files alternated: 0.24, OKModel, 0.24, …).

| Operation                               | 0.24 path ops/s (p50 / p99 ms) | OKModel client ops/s (p50 / p99 ms) |
| --------------------------------------- | ------------------------------ | ----------------------------------- |
| insert                                  | 2,420 (0.357 / 1.23)           | 1,578 (0.569 / 1.59)                |
| point update                            | 2,112 (0.419 / 1.60)           | 1,593 (0.564 / 1.57)                |
| select by id (`select` / `one`)         | 10,702 (0.082 / 0.32)          | 6,997 (0.117 / 0.46)                |
| 20 rows (`select().limit(20)` / `find`) | 6,869 (0.124 / 0.50)           | 6,455 (0.124 / 0.57)                |
| page of 20, keyset                      | – (no equivalent in the bench) | 3,217 (0.223 / 1.00)                |
| mixed: read + update                    | 1,440 (0.625 / 1.81)           | 1,292 (0.703 / 1.87)                |

Round-to-round spread is wide (the machine is shared): 0.24 insert 2,142–2,644 ops/s, update 1,598–2,359, select 9,495–12,437; OKModel insert 1,368–1,734, update 1,319–1,940, one 5,302–8,241, page 2,215–3,834. Differences under about 1.3× are inside that noise.

## Other groups the coming steps touch (current numbers, single run, not paired)

**Live-query fan-out** (`g16`, PGlite, 20 events per point, no PostgreSQL involved):

| Subscribers | delivered | wall ms | p50 / p99 ms per event | events/s |
| ----------- | --------- | ------- | ---------------------- | -------- |
| 10          | 200       | 190.9   | 6.78 / 42.47           | 104.8    |
| 50          | 1,000     | 605.7   | 24.69 / 59.29          | 33.0     |
| 100         | 2,000     | 1,012.4 | 47.28 / 75.02          | 19.8     |
| 200         | 4,000     | 1,690.4 | 78.85 / 128.84         | 11.8     |

**Hybrid search** (`g17`, real PostgreSQL, full corpus sizes up to 1M, seeded in 535 s, whole run 765 s; one pass of 20 latency samples per cell):

| Rows      | text p50 / p99 ms | vector p50 / p99 ms | hybrid p50 / p99 ms |
| --------- | ----------------- | ------------------- | ------------------- |
| 1,000     | 2.14 / 7.54       | 3.04 / 4.82         | 2.61 / 4.26         |
| 10,000    | 6.11 / 9.63       | 10.72 / 15.19       | 9.38 / 15.81        |
| 100,000   | 64.41 / 76.39     | 76.17 / 106.07      | 90.86 / 128.89      |
| 1,000,000 | 689.18 / 960.73   | 782.93 / 924.67     | 832.85 / 1,030.11   |

Backfill kill/resume (50,000 rows, killed after 2,000 embeds): resumable, resume wall 63.3 s. Precision@10 of the approximate path against the exact one was 0.008–0.167 for `vector` and 0–0.117 for `hybrid` (synthetic hash embeddings; the group asserts no floor). Reported as measured.

**Signal fan-out to SSE subscribers** (`g03-signal-sse-memory`, `load-app` with the in-process memory signal driver, 100 → 500 subscribers, single run): 0.70 open fds per subscriber (380 at 500), RSS slope 1.32 MB/min over the run, peak RSS 73.3 MB. The group's own cross-check against the doctor's `FD_COST_PER_SUBSCRIBER = 1.5` read +113.5 %; that constant was fitted on macOS (1.41 observed there). Redis was not running (see above) and this path does not use it.

## Cold start and memory (`g20-cold-start-store`)

Fresh `bun run src/bench/cold-start-probe.ts <arm>` processes: **10 per arm** after a discarded round, arms rotated. The store arms have their own database with tables in place; the engine state (journal, runs, channel ledger, durable KV) runs on the store's database. Median (min – max) of 10:

|                              | No store (the existing row) | 0.24 `store.sql` (a few tables) | OKModel `store.sql`, 33 tables |
| ---------------------------- | --------------------------- | ------------------------------- | ------------------------------ |
| Server listening (ms)        | 28.8 (22.2 – 34.6)          | 55.9 (49.2 – 75.9)              | 90.3 (77.3 – 113.4)            |
| Boot (ms)                    | 41.7 (33.5 – 46.7)          | 75.9 (65.5 – 100.5)             | 119.3 (104.5 – 161.4)          |
| First request (ms)           | 56.4 (44.7 – 67.1)          | 17.4 (16.1 – 27.8)              | 19.7 (17.4 – 25.7)             |
| All three (ms)               | 127.2 (108.2 – 148.4)       | 142.8 (135.2 – 201.7)           | 232.7 (199.4 – 297.2)          |
| RSS after boot (MB)          | 38.0                        | 49.5                            | 64.7                           |
| RSS after first request (MB) | 47.6                        | 54.3                            | 68.8                           |

The 33 tables are the 22 engine, 3 auth and 5 vault tables of `okengine/tables` plus 3 application tables. "Server listening" is what the existing cold-start row measures (script start to `serve`), here with the store's imports included; the existing `src/runtime/cold-start.bench.ts` reads 23.3 ms against its 75 ms budget in the same session. The no-store arm's first request is slower than the store arms' (not diagnosed; likely lazily loaded modules landing there), so **compare the "all three" row**, not the columns one by one. The OKModel arm opens its client and checks migration state at boot; the 0.24 arm runs its DDL at boot. No budget is claimed or asserted here.

## Package weight (`g21-package-weight`, ref `origin/dev` = `09f0a32`)

Packed the way the release packs: `scripts/publish.ts --npm-only --force` runs `bun run build` (the Console SPA), then `npm publish --ignore-scripts`, so the bench exports the ref into a clean directory (ignored local files such as `src/bench/results/` never count), builds with `NODE_ENV=production`, and runs `npm pack --ignore-scripts`. `files` is unchanged.

| Package      | Tarball (compressed)   | Unpacked                 | Files |
| ------------ | ---------------------- | ------------------------ | ----- |
| `okengine`   | 4,040,370 B (3.85 MiB) | 15,960,512 B (15.22 MiB) | 1,928 |
| `create-oke` | 96,132 B               | 366,598 B                | 94    |

`okengine` by top directory (unpacked): `src/console` 6.85 MB (695 files, mostly the prebuilt SPA), `src/elements` 2.05 MB, `src/kernel` 1.34 MB, `site/content/docs` 1.17 MB (136), `src/drivers` 0.80 MB, `src/cli` 0.77 MB, `src/compiler` 0.45 MB.

The 20 largest files of `okengine`:

| #   | File                                                             | Bytes   |
| --- | ---------------------------------------------------------------- | ------- |
| 1   | `src/console/ui-next/dist/assets/index-N1w5IBpv.js`              | 393,450 |
| 2   | `src/console/ui-next/dist/assets/store-page-DRmXwnNG.js`         | 344,540 |
| 3   | `src/console/ui-next/dist/assets/react-dom-CL4ilAWB.js`          | 217,863 |
| 4   | `src/console/ui-next/dist/assets/shortcut-keys-DhyTRB9a.js`      | 181,661 |
| 5   | `src/console/ui-next/dist/assets/highlighted-json-BbZ9Di8F.js`   | 181,242 |
| 6   | `src/console/ui-next/dist/assets/typescript-bsJCZSQ-.js`         | 181,073 |
| 7   | `src/console/ui-next/dist/assets/xyflow-C19nlqlf.js`             | 179,122 |
| 8   | `src/console/ui-next/dist/assets/tsx-udAQXfEw.js`                | 175,529 |
| 9   | `src/console/ui-next/dist/assets/observability-page-B0Rf34Iu.js` | 169,553 |
| 10  | `src/console/ui-next/dist/assets/index-CxP09lC5.css`             | 156,892 |
| 11  | `src/compiler/extract.ts`                                        | 150,609 |
| 12  | `src/console/server/flows.ts`                                    | 137,516 |
| 13  | `src/runtime/json-code-block.ts`                                 | 124,094 |
| 14  | `src/kernel/app.ts`                                              | 120,244 |
| 15  | `src/compiler/extract.test.ts`                                   | 82,700  |
| 16  | `src/kernel/fx.ts`                                               | 81,423  |
| 17  | `src/elements/ai/runtime.ts`                                     | 78,863  |
| 18  | `src/console/ui-next/dist/assets/units-page-CGpcw0Em.js`         | 70,511  |
| 19  | `src/console/ui-next/dist/assets/element-icons-CjF72UW7.js`      | 69,270  |
| 20  | `src/cli/dev.ts`                                                 | 67,852  |

What ships that is not library code (the categories overlap, for example a seed's test is in both; the union is 618 files, 3,806,455 B, 23.8 % of the unpacked size):

| Kind                                                      | Files | Bytes     |
| --------------------------------------------------------- | ----- | --------- |
| Tests (`*.test.ts`)                                       | 542   | 3,318,945 |
| Benches (`*.bench.ts`, `src/bench/**`)                    | 33    | 235,897   |
| Seeds (`*seed*.ts`, including their tests)                | 18    | 219,584   |
| Fixtures (`fixtures/`, `*.fixture.ts`)                    | 27    | 30,988    |
| Golden file (`src/elements/store/list-query.golden.json`) | 1     | 16,341    |
| Test-helper modules (`*test-helpers*`)                    | 5     | 25,629    |

Seed, fixture and golden files that ship, by path: `src/compiler/fixtures/**` (the `skyport` sample app and its expected manifest, `raw/`, `triggers/`), `src/manifest/fixtures/*.json` (3), `src/elements/ai/decisions/fixtures/*.json` (4), `src/elements/store/resource-list-docs.fixture.ts`, `src/elements/store/list-query.golden.json`, the Console fixtures `src/console/ui-next/src/features/{flows,vault}/lib/fixture.ts` and `…/observability/lib/run-fixture.ts`, and the Console seed scripts `src/console/ui-next/{seed-*,ui-next-seed*}.ts`. Of the seeds, `src/elements/store/seed.ts`, `src/cli/db-seed.ts` and `src/cli/ask-seed.ts` are product code (`oke db seed`, `oke ask`), not test data. `create-oke` ships 10 test files (90,591 B) and no fixtures or seeds. The `okengine/test` export (`src/testing.ts`) is shipped on purpose.

## Findings

Each is a measurement for the report. None was fixed here.

1. **OKModel is slower per call than the 0.24 SQL path on every single-operation engine-state phase measured**, by about ×1.4 to ×4 (KV ×1.5–2.2, runs append ×1.5, journal ×1.6–3.3, cron ×1.5–2.0, idempotency ×2.1–4.1, ledger ×1.4–2.6). In absolute terms that is 0.1–1.3 ms per call on this setup. The cause was not diagnosed. This is one connection and one op at a time; behaviour under concurrency was not paired.
2. **`runs.query` on OKModel loads every stored event into DuckDB per call**: 623 ms at 4,400 rows against 0.64 ms for the 0.24 driver's SQL, so its cost grows with the table.
3. **Signal `broadcast` fan-out is ×4.7 to ×9.7 slower on OKModel** (10 / 50 / 200 subscribers), and publish-to-deliver of a single `once` message is ×2.2.
4. **Legacy `once` delivery degrades at 8 and 16 competing consumers** (about 4–5 ms/message at 1–4 consumers to 10–21 ms at 8–16, reproduced in a second sample), while OKModel stays flat (5–10 ms). There OKModel is about ×2 faster.
5. **An app with an OKModel store costs about +105 ms (median) from script start to first response and +27 MB RSS over no store**, and +90 ms / +15 MB over a 0.24 store.
6. **Package: 23.8 % of the unpacked `okengine` tarball (542 test files, 33 bench files, seeds, fixtures) is not library code.** `files` lists `src` whole. A published tarball also carries `src/bench/**`, including this directory's files.
7. **Harness defects fixed on the way** (bench code only): artifacts stamped "Apple M4, 24GB" whatever the host (now the real machine); `g08-store-sql` and `g08-store-kv-durable` registered their `beforeAll` at file level, so they failed when skipped without a database (now inside the gated `describe`); `bun test` sets `NODE_ENV=test`, which changes what Vite emits, so the package bench builds with `NODE_ENV=production` as the release does.

## Indicative only

These samples are thin; do not quote them to the decimal.

- `runs.query` (10 × 10 on a growing table, one table size), the channel ledger rows (two samples that differ by up to ×1.4), `signal.once-c1…c4` (two samples differing by up to ×1.8).
- Store CRUD: median of 5 rounds with 1.2–1.7× spread between rounds.
- Cold start: 10 processes per arm, min–max shown.
- G16, G17 and G3b: one run, one pass each. G17 precision@10 comes from synthetic embeddings.
- Everything: one shared cloud VM with PostgreSQL on the same host, no pooler, default PostgreSQL settings. Use ratios and shapes, not absolute milliseconds, and re-take the baseline on the machine you compare on.
