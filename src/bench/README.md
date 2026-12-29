# src/bench/ — System Load Harness

Reusable load-test harness modeled on `src/kernel/horizontal-child.ts` +
`horizontal.integration.test.ts`. One full-featured app child
(`load-app.ts` / `load-child.ts`) serves all bench routes; one `.bench.ts`
file per group emits a disclaimer-stamped JSON artifact into
`src/bench/results/` (gitignored).

> **Disclaimer (applies to every artifact):** these numbers are for
> **regression trend analysis on this hardware** — not production SLA
> targets. Kernel scheduler, TCP stack and allocator differ from machine to
> machine. Use them to detect relative regressions between commits, not to size
> prod capacity. Every artifact stamps the machine it ran on (`machineInfo()` in
> `lib/report.ts`).

## Prerequisites

```bash
cd examples/keel && oke dev          # keep running: pg :15850, redis :16850, pgdog :24850
export OKE_BENCH=1
export OKE_TEST_POSTGRES=1
export DATABASE_URL=postgres://...@127.0.0.1:24850/oke   # via pgdog
export OKE_TEST_REDIS_URL=redis://127.0.0.1:16850
```

Credentials are read from the environment at runtime — never hardcode or
print them (`examples/keel/.env.local` is the local source).

The groups that need only PostgreSQL (G2, G3a, G8, G9, G17 and the paired groups
below) also run on a plain container, which is how `BASELINE-0.25.md` was taken:

```bash
docker run -d --name oke-bench-pg --network host -e POSTGRES_PASSWORD=postgres postgres:16 -c max_connections=300
export OKE_BENCH=1 OKE_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
```

## Env gating

Mirrors `horizontal.integration.test.ts`:

```typescript
const LIVE_PG = process.env.OKE_TEST_POSTGRES_URL?.trim()
  ?? (process.env.OKE_TEST_POSTGRES === "1" ? process.env.DATABASE_URL : undefined);
const LIVE_REDIS = process.env.OKE_TEST_REDIS_URL ?? process.env.REDIS_URL;
describe.skipIf(!process.env.OKE_BENCH || !LIVE)(...);
```

## Commands

| Command                                       | What                                                         |
| --------------------------------------------- | ------------------------------------------------------------ |
| `bun run bench:load`                          | run every `src/bench/*.bench.ts` group (10 min timeout each) |
| `bun test src/bench/g03-signal-once.bench.ts` | run one group                                                |

### Group execution order

Phase 0 (harness) → **G12** (doctor fd check) → G2, G4, G7, G8, G9,
G13 → G3 (re-verifies G12 fd estimate) → G5 → G6 → G10 → G11 → G14

- **G16** — Live query fan-out (subscribers × stamped EXISTS).

### Removed groups

These measured the 0.24 store handle and its stamp lock, and went with it. Their numbers stay in
`REPORT.md` and `BASELINE-0.25.md` as the record of that path.

| File                       | Measured                                   | Now                                       |
| -------------------------- | ------------------------------------------ | ----------------------------------------- |
| `g01-rls-stamp`            | the serialized RLS stamp queue             | removed                                   |
| `g08-store-sql`            | store CRUD on the 0.24 path                | `g19-okmodel-store-crud`, same operations |
| `g08-conn-oversubscribe`   | the stamp lock over a shared connection    | removed                                   |
| `g15-postgres-degradation` | queueing on the stamp lock when SQL stalls | removed                                   |

### Baseline groups (0.24 SQL path against OKModel)

`BASELINE-0.25.md` records one run of these, taken before the 0.24 SQL path was
removed. Legacy and OKModel use the same tables on one server (see
`lib/engine-pair.ts`), arms alternate run by run, and a number is the median of
10 runs after a discarded warm-up (`lib/pair.ts`).

| File                     | Measures                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `g18-engine-state-pair`  | durable KV, runs, journal (`put`, `put-entries`, `claim`, `append`, `update`, fenced `put`, `cas`), cron lease, idempotency, channel ledger — both paths                                                      |
| `g19-okmodel-store-crud` | the same operations through a bare OKModel client: insert, update, `one`, `find`, `page`, `tx-one`, `tx-two`                                                                                                  |
| `g18-kv-floor`           | KV `get` hit, `get` miss and `delete`, six arms: raw `Bun.SQL`, the same SQL as OKModel sends, that with `prepare: false`, the bare OKModel client, the 0.24 path, okengine's adapter — what each layer costs |
| `g20-cold-start-store`   | boot, first request, RSS: no store, an OKModel store of 33 tables; the OKModel arm also times its first write on the engine client                                                                            |
| `g21-package-weight`     | `npm pack` as the release does it: tarball and unpacked size, files, what ships that isn't library code                                                                                                       |

`OKE_BENCH_CAL=1` shrinks any of them for a calibration pass.

`ADDENDUM-0.25.md` sits beside the baseline and leaves it as taken. It audits the
statements each call sends, gives the raw `Bun.SQL` floor (`g18-kv-floor`), and
compares these groups before and after the engine-state performance work: each
group ran in a checkout of the commit before the work and in this branch, in
alternating sessions, so the machine's drift reaches both.

### Manual child modes

```bash
bun run src/bench/load-child.ts serve 6601 &
curl -s localhost:6601/_/ready     # {"ready":true,"pid":...,"port":6601,...}
kill %1

bun run src/bench/load-child.ts flood-sse http://127.0.0.1:6601 bench-live 200
bun run src/bench/load-child.ts sustained http://127.0.0.1:6601 50 60
bun run src/bench/load-child.ts shutdown-test   # drains on SIGTERM
```

## Fix protocol

Run → capture JSON + command → if issue found: minimal root-cause fix
(+ unit test when touching doctor/kernel/store/signal) → re-run affected
group(s) only; sustained runs always restart from t=0. Record
`measured → issue → fix → re-measured` in the artifact. If a fix is too
large/risky (e.g. pooling redesign): stop and report explicitly.

## Layout

```
lib/report.ts         artifact writer, machine stamp, percentile / median / phase helpers
lib/phase.ts          one sequential timed phase merged into an artifact's metrics
lib/pair.ts           legacy-vs-OKModel alternation: median of 10 runs, warm-up discarded
lib/engine-pair.ts    both engine-state paths opened on one database
lib/app-schema.ts     the 33-table OKModel schema of the cold-start app
lib/infra.ts          live-env resolution (one PostgreSQL URL shared with the test suites), waitFor
lib/rss-sampler.ts    RSS/open-fd sampler + leak slope
lib/event-loop-lag.ts setInterval-drift probe
load-app.ts           the served app (all bench routes)
load-child.ts         multi-mode entrypoint (serve / flood-sse / sustained / shutdown-test)
cold-start-probe.ts   one fresh-process boot of a bench app (G20)
BASELINE-0.25.md      committed record of the 0.24-vs-OKModel baseline
ADDENDUM-0.25.md      statement audit, raw floor, and before/after of the engine-state performance work
results/              JSON artifacts (gitignored)
```
