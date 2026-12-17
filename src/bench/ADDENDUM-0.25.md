# Addendum to BASELINE-0.25 — engine-state performance on OKModel

`BASELINE-0.25.md` stays as taken. This file audits what the OKModel path
sent to the database, measures the floor under it, and compares the groups
before and after the okengine-side work. Hardware, disclaimer, and method
follow the baseline; numbers are for trend on this machine only.

## Method

- **Before** is the commit the work branched from (`5ff2ea0`, checked out beside
  this one); **after** is this branch. Each group ran in both, in alternating
  sessions (order flips each round), against one local PostgreSQL 16 server,
  so drift in the machine reaches both. A cell is the median of the sessions'
  medians; inside a session the arms alternate run by run and a number is the
  median of 10 runs after a discarded warm-up (`lib/pair.ts`).
- The **0.24 path** column is the legacy arm's number, taken from both trees
  (the 0.24 code is the same in both, so it is the control: it should not move).
- Statement counts come from the server's statement log (`log_statement = all`)
  while one call ran on an idle database, on the same two checkouts.
- Sessions: 2 before / 2 after for `g18-engine-state-pair`, 5 / 2 for
  `g18-signal-pair`, 2 / 2 for `g08-store-sql` and `g19`, 2 / 2 for
  `g20-cold-start-store`.

## 1. Audit — statements per call

Statements the database received for one call, `BEGIN` and `COMMIT` included.

| Call                         | 0.24 path | OKModel before | OKModel after | of which `BEGIN`/`COMMIT` before → after |
| ---------------------------- | --------: | -------------: | ------------: | ---------------------------------------: |
| `kv.set`                     |         2 |              2 |             1 |                                    0 → 0 |
| `kv.set ttl`                 |         2 |              2 |             1 |                                    0 → 0 |
| `kv.get hit`                 |         1 |              1 |             1 |                                    0 → 0 |
| `kv.get miss`                |         1 |              1 |             1 |                                    0 → 0 |
| `kv.delete`                  |         1 |              1 |             1 |                                    0 → 0 |
| `journal.put new`            |         1 |              5 |             1 |                                    2 → 0 |
| `journal.get`                |         2 |              2 |             2 |                                    0 → 0 |
| `journal.acquireLease`       |         4 |              6 |             1 |                                    2 → 0 |
| `journal.appendEntry fenced` |         1 |              6 |             1 |                                    2 → 0 |
| `journal.updateEntry fenced` |         1 |              6 |             1 |                                    2 → 0 |
| `journal.put fenced`         |         1 |              5 |             1 |                                    2 → 0 |
| `journal.renewLeaseExpiry`   |         1 |              6 |             1 |                                    2 → 0 |
| `journal.cas`                |         5 |              7 |             7 |                                    2 → 2 |
| `journal.releaseLease`       |         1 |              1 |             1 |                                    0 → 0 |
| `journal.listOrphans`        |         1 |              1 |             1 |                                    0 → 0 |
| `cron.acquireLease won`      |         4 |              6 |             1 |                                    2 → 0 |
| `cron.acquireLease held`     |         3 |              5 |             1 |                                    2 → 0 |
| `cron.get`                   |         1 |              1 |             1 |                                    0 → 0 |
| `idem.claim new`             |         2 |              6 |             1 |                                    2 → 0 |
| `idem.complete`              |         1 |              5 |             1 |                                    2 → 0 |
| `idem.claim replay`          |         3 |              7 |             2 |                                    2 → 0 |
| `runs.append`                |         1 |              1 |             1 |                                    0 → 0 |
| `runs.query count`           |         1 |              1 |             2 |                                    0 → 0 |
| `ledger 1 receipt+flush`     |         1 |              1 |             1 |                                    0 → 0 |
| `ledger open`                |        11 |              5 |             5 |                                    0 → 0 |

Signals are not in the table: one `once` or broadcast emit and the drain it
wakes (`NOTIFY` starts a drain on every bus that listens) are counted together
in the audit and depend on how many consumers are subscribed. In the audit window
a broadcast emit went from 12 statements (two of them `BEGIN`/`COMMIT`) to 5,
and a `once` claim from several round trips to one `UPDATE … RETURNING`.

**Where the OKModel path opened a transaction around one statement** (before):
`journal.put` of a header, the fenced `appendEntry`, `updateEntry`, `put` and
`renewLeaseExpiry` (a `FOR SHARE` fence lock statement ahead of the write),
`acquireLease`, the cron lease claim, the idempotency claim, `complete`, `remove`
and replay, and the emit of one signal message.

**Where it added statements** the 0.24 path did not send: the `FOR SHARE` fence
lock before every fenced write, a separate read and write for a lease claim,
the claim of a signal message in several round trips, a clock read separate
from the fan-out read, and a `DELETE` of expired KV rows before every `set`.

After the work each of those is one statement, or (an idempotency replay,
`runs.query`) two. A step that needs
several statements to stand or fall together (a run with its entries, the
journal `cas`) still runs in one transaction. `journal.cas` is 7 statements
against 5 on the 0.24 path and is left: it is a locked read, an entry read, and a
write that must commit together, and only the decision resume path calls it.

## 2. The floor

KV `get` hit, `get` miss and `delete` were already one statement on both paths
(the baseline measured OKModel at ×1.8 on `get`). A raw `Bun.SQL` pool running
the same statement shows what remains:

| Phase         | raw `Bun.SQL` | 0.24 path | OKModel | OKModel − raw |
| ------------- | ------------: | --------: | ------: | ------------: |
| `kv.get-hit`  |         73 µs |     73 µs |  152 µs |        +80 µs |
| `kv.get-miss` |         64 µs |     66 µs |  113 µs |        +49 µs |
| `kv.delete`   |        234 µs |    236 µs |  344 µs |       +109 µs |

The 0.24 path sits on the raw number. OKModel sends the same statement and
costs 50–110 µs more on every call on the machine this table was taken on.

This section first put that cost "in OKModel's client". It did not show it: the
OKModel arm timed okengine's own KV adapter, not the client. Section 6 splits the
gap with a bare-client arm and an arm that holds the SQL text and the prepare
mode equal, and replaces the attribution.

## 3. `runs.query` and the signal fan-out

`runs.query` read every row of `oke_runs`, opened a DuckDB instance, and
rebuilt the `runs` table from the events for each call; of the 518 ms the audit
measured for 4,400 events, about 500 ms was the rebuild (loading the rows
12–25 ms, the query itself 2 ms). The store now keeps its session, reads the
ids, loads the payloads it has not seen, and appends them to the table when
that leaves every column and printed value what a rebuild gives (a new column,
a type change, a decimal that would round, a shrinking history, or a query that
wrote to the table rebuild it). It closes after 30 s idle. The cost per call no
longer grows with the history, only with what is new.

The signal fan-out read the database clock and the rows in separate
statements, and `once` claims took several round trips; both are one statement.

## 4. Before and after

| Phase                  | 0.24 path | OKModel before | OKModel after | after ÷ 0.24 path |
| ---------------------- | --------: | -------------: | ------------: | ----------------: |
| `kv.set`               |     0.353 |          0.609 |         0.445 |             ×1.26 |
| `kv.get-hit`           |     0.068 |          0.122 |         0.128 |             ×1.89 |
| `kv.get-miss`          |     0.062 |          0.114 |         0.115 |             ×1.87 |
| `kv.delete`            |     0.225 |          0.316 |         0.314 |             ×1.39 |
| `runs.append`          |     0.230 |          0.326 |         0.320 |             ×1.39 |
| `runs.query-count`     |     0.438 |        568.805 |         4.565 |            ×10.42 |
| `journal.put`          |     0.266 |          0.959 |         0.463 |             ×1.74 |
| `journal.claim`        |     0.618 |          1.178 |         0.508 |             ×0.82 |
| `journal.append`       |     0.247 |          1.111 |         0.442 |             ×1.79 |
| `journal.update`       |     0.290 |          1.226 |         0.464 |             ×1.60 |
| `journal.put-fenced`   |     0.271 |          0.942 |         0.456 |             ×1.68 |
| `cron.claim-won`       |     0.604 |          1.168 |         0.418 |             ×0.69 |
| `cron.claim-held`      |     0.233 |          0.503 |         0.126 |             ×0.54 |
| `idempotency.claim`    |     0.338 |          1.142 |         0.410 |             ×1.21 |
| `idempotency.complete` |     0.272 |          0.884 |         0.372 |             ×1.37 |
| `idempotency.replay`   |     0.221 |          1.094 |         0.299 |             ×1.35 |
| `ledger.write-flush`   |     0.533 |          0.873 |         0.727 |             ×1.36 |
| `ledger.open`          |    13.862 |         20.644 |        17.507 |             ×1.26 |

| Phase                 | 0.24 path | OKModel before | OKModel after | after ÷ 0.24 path |
| --------------------- | --------: | -------------: | ------------: | ----------------: |
| `signal.once-latency` |     4.585 |         11.223 |         5.853 |             ×1.28 |
| `signal.once-c1`      |     3.364 |          5.436 |         3.684 |             ×1.10 |
| `signal.once-c2`      |     3.255 |          5.765 |         2.814 |             ×0.86 |
| `signal.once-c4`      |     3.102 |          5.742 |         3.270 |             ×1.05 |
| `signal.once-c8`      |     3.519 |          6.425 |         3.346 |             ×0.95 |
| `signal.once-c16`     |    12.787 |          6.937 |        14.731 |             ×1.15 |
| `signal.fanout-n10`   |     0.069 |          0.493 |         0.230 |             ×3.33 |
| `signal.fanout-n50`   |     0.017 |          0.217 |         0.074 |             ×4.29 |
| `signal.fanout-n200`  |     0.006 |          0.074 |         0.035 |             ×6.22 |

`signal.once-c16` is bimodal: from session to session the legacy arm alone
moved between 2 and 24 ms/op, and the OKModel arm followed it within the same session. With the same sequence
run alone, the OKModel arm took 0.75 s per 200 messages after and 1.2 s before.
The row does not support a claim in either direction.

Groups the work does not touch (a control: they should not move):

| Phase         | Before | After | Change |
| ------------- | -----: | ----: | -----: |
| `insert`      |  0.228 | 0.212 |    -7% |
| `update`      |  0.264 | 0.204 |   -23% |
| `select`      |  0.069 | 0.064 |    -7% |
| `select-list` |  0.096 | 0.097 |    +1% |
| `mixed`       |  0.343 | 0.319 |    -7% |

| Phase    | Before | After | Change |
| -------- | -----: | ----: | -----: |
| `insert` |  0.439 | 0.337 |   -23% |
| `update` |  0.353 | 0.398 |   +13% |
| `one`    |  0.111 | 0.115 |    +5% |
| `find`   |  0.122 | 0.107 |   -12% |
| `page`   |  0.212 | 0.280 |   +32% |
| `mixed`  |  0.450 | 0.520 |   +16% |

### Cold start (`g20-cold-start-store`)

| Arm     | Measure               | Before | After |
| ------- | --------------------- | -----: | ----: |
| none    | server listening (ms) |     23 |    21 |
| none    | boot (ms)             |     35 |    31 |
| none    | first request (ms)    |     46 |    41 |
| none    | all three (ms)        |    104 |    93 |
| none    | RSS after boot (MB)   |   38.1 |  38.1 |
| legacy  | server listening (ms) |     53 |    49 |
| legacy  | boot (ms)             |     75 |    67 |
| legacy  | first request (ms)    |     18 |    17 |
| legacy  | all three (ms)        |    147 |   139 |
| legacy  | RSS after boot (MB)   |   49.6 |  49.5 |
| okmodel | server listening (ms) |     90 |    85 |
| okmodel | boot (ms)             |    125 |   118 |
| okmodel | first request (ms)    |     19 |    18 |
| okmodel | all three (ms)        |    231 |   223 |
| okmodel | RSS after boot (MB)   |   64.8 |  64.7 |

The numbers moved by the same amount in the arm with no store (the machine's
drift between the two checkouts' sessions), so there is no cold-start gain to
claim. A change that loaded the engine-state stores while the client connects
was measured and dropped for that reason. Where the OKModel arm's extra
start-up goes, measured as imports in a fresh process: `okmodel`, `okmodel/pg`,
the Bun adapter and tenancy about 27 ms and 9 MB; `okengine/tables` about
11 ms and 7 MB; the engine-state stores, loaded only after a client is
selected, about 10 ms and 2.5 MB. The rest is OKModel's: the connection, the
migration-state check that stops a start on a database that is behind (OKM1520,
kept), and the validation engine loaded on the first write. The stores are
already behind the client's selection; making them lazy one by one would change
the synchronous `EngineState` shape the suites rely on for about 10 ms.

## 5. What remains OKModel's

| What                  | Number                                                                                                                 | Where                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Unprepared statements | +32 to +43 µs per call over the same SQL on a prepared statement (`prepare: false` on the Bun adapter's pool)          | OKModel Bun adapter (section 6)                                                       |
| The client's own code | +8 to +10 µs per call over that unprepared statement                                                                   | OKModel client (section 6)                                                            |
| Transaction release   | `RESET ALL` and `pg_advisory_unlock_all()` on every `db.tx` release, sent in the same message as `COMMIT` since 0.11.2 | OKModel driver contract (`DriverConnection.release`); a step in a transaction pays it |
| First write           | the validation engine; OKModel 0.12 loads it itself (the 0.11.2 `preloadValidation()` call is gone)                    | OKModel (0.12 loads it; okengine no longer calls it)                                  |
| Connect               | the connect and the migration-state check before the first call                                                        | OKModel (kept: a database that is behind stops the start)                             |
| Start-up weight       | `okmodel` and its adapter, about 27 ms and 9 MB as imports                                                             | OKModel                                                                               |
| Typed writes          | no sub-select, no `SKIP LOCKED`, no `COALESCE(x, 0) + 1`                                                               | OKModel API; okengine uses `raw` for those statements                                 |

The remaining OKModel/0.24 gap on the paths measured is a factor of 1.2 to 1.9
(`get` ×1.9, `delete` ×1.4, `journal.append` ×1.8). For a one-statement call it is
the unprepared statement and the client's own code (section 6); okengine's adapter
adds nothing to it. A multi-statement step adds its transaction (section 6).

## 6. On okmodel 0.11.2

okmodel 0.11.2 is adopted (`^0.11.2`, peer and dev). Everything above was taken on
0.11.1. This section re-measures on 0.11.2, splits the KV gap, and corrects the
attribution of section 2.

**Setup.** Bun 1.4.4 · PostgreSQL 16.15 on the same VM, over `127.0.0.1` · VM: Intel Xeon
2.30 GHz, 4 vCPU, 16 GB, Linux 6.18 (Firecracker) · `fsync = off`, `shared_buffers`
128 MB. The VM is a different machine from the sections above, so no number here
compares with one there; the comparisons are between the two trees below.
`g18-*`, `g19`: **warm process**, a discarded warm-up run, then 10 runs of 2,000
sequential operations, median (`g19`: one pass of 2,000 per phase). `g20`: **cold**, a
fresh process per sample, one discarded round. Before is `dev` on 0.11.1 (a checkout
beside this one); after is this branch on 0.11.2. Trees alternate session by session:
5 sessions of each for `g18-*` and `g19`, 3 for `g20`; a cell is the median of the
sessions' medians. The 0.24 path runs the same code in both trees, so it is the control:
single-statement rows moved by up to ±18 % between trees with no change on its side
(`journal.claim`, `cron.claim-held`), so no single-statement row below is a claim.

### The KV gap, split (`g18-kv-floor`)

The OKModel arm of section 2 timed okengine's KV adapter, not the client. The bench now
runs six arms on the same table shape; each difference is one thing:

| Arm          | What it runs                                                                                          | Difference isolates                                    |
| ------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `raw`        | `Bun.SQL`, pool of one, the 0.24 path's statement                                                     | the floor                                              |
| `same`       | the same pool, the SQL text OKModel's `one()` / `delete()` sends (five columns, `limit 2`)            | `same − raw`: the shape of the statement               |
| `unprepared` | that pool with `prepare: false`, as OKModel's Bun adapter opens its own (`max: 10`, `prepare: false`) | `unprepared − same`: giving up cached named statements |
| `bare`       | the client's `one()` / `delete()`, no okengine code                                                   | `bare − unprepared`: the client's own code             |
| `legacy`     | the 0.24 path                                                                                         | —                                                      |
| `okmodel`    | okengine's KV adapter (`engine-state/kv.ts`)                                                          | `okmodel − bare`: okengine's adapter                   |

Microseconds per call on 0.11.2. 0.11.1 gives the same picture: `okmodel − bare` −2.5 to +3.3 µs, `unprepared − same` +26 to +44 µs, `bare − unprepared` +8 to +10 µs.

| Phase         | `raw` | `same` | `unprepared` | `bare` | `legacy` | `okmodel` |
| ------------- | ----: | -----: | -----------: | -----: | -------: | --------: |
| `kv.get-hit`  |  57.8 |   59.4 |        102.5 |  112.6 |     61.4 |     110.8 |
| `kv.get-miss` |  55.4 |   56.8 |         97.7 |  107.4 |     58.4 |     105.7 |
| `kv.delete`   |  60.0 |   61.1 |         92.8 |  103.2 |     63.9 |     106.2 |

| Phase         | adapter ÷ bare (0.11.2 · 0.11.1) | bare ÷ raw (0.11.2 · 0.11.1) | `same − raw` | `unprepared − same` | `bare − unprepared` | `okmodel − bare` |
| ------------- | -------------------------------: | ---------------------------: | -----------: | ------------------: | ------------------: | ---------------: |
| `kv.get-hit`  |                    ×0.98 · ×1.03 |                ×1.95 · ×1.83 |      +1.6 µs |            +43.1 µs |            +10.1 µs |          −1.8 µs |
| `kv.get-miss` |                    ×0.98 · ×0.99 |                ×1.94 · ×1.90 |      +1.4 µs |            +40.9 µs |             +9.7 µs |          −1.7 µs |
| `kv.delete`   |                    ×1.03 · ×0.97 |                ×1.72 · ×1.56 |      +1.1 µs |            +31.7 µs |            +10.4 µs |          +3.0 µs |

- **The adapter owns none of it.** `okmodel − bare` is −2 to +3 µs, the sign changes from
  session to session, and the adapter is faster than the bare call on two of three phases. Nothing
  in `engine-state/kv.ts` changes: its extra layers (error mapping, the live-row check, the
  decode) cost less than the noise. A second lookup or a second decode path does not exist to remove.
- **The statement is not it either**: `same − raw` is about +1 µs.
- **Most of the bare client's gap is the prepare mode.** The OKModel Bun adapter opens its pool with
  `prepare: false` (it refuses named statements on Bun.sql; its code gives the type-handling
  reason). The same SQL on a pool with `prepare: false` costs +32 to +43 µs. The 0.24 path
  runs on Bun.sql's default, cached named statements, which is why it sits on the raw number.
- **The client's own code is +8 to +10 µs** over that. Of the 43–55 µs between the bare client and
  the raw pool, the prepare mode is 73–79 %, the client's code 18–24 %, and the statement shape 2–3 %.
  OKModel reported a smaller total (0.02–0.04 ms over a raw pool with the wire, 2–7 µs without); why
  its reference differs from this one (pool settings, statement) was not established here.

This replaces "+50 to +110 µs fixed OKModel client cost". The cost is real and it is not okengine's:
it is the Bun adapter's prepare mode and, much smaller, the client's code. Making named statements
available on Bun.sql is OKModel's change to make; okengine has no setting for it.

### What 0.11.2 moved: transactions

`tx()` with one statement is three server messages instead of five: the release
(`RESET ALL`, `pg_advisory_unlock_all()`) travels in the same message as `COMMIT` now. The
SQL a call sends does not change, so the statement counts of section 1 are the same
(`log_statement` logs `COMMIT; RESET ALL; …` as one statement). The gain is round trips:

| Phase (ms per call)                        | 0.24 path before · after | OKModel 0.11.1 | OKModel 0.11.2 | change |
| ------------------------------------------ | -----------------------: | -------------: | -------------: | -----: |
| `journal.cas` (7 statements, one `tx`)     |            0.595 · 0.572 |          1.544 |          1.291 |  −16 % |
| `journal.put-entries` (header + 3 entries) |            0.314 · 0.298 |          1.063 |          0.827 |  −22 % |
| `g19` `tx-one` (one update in `tx()`)      |                        — |          0.518 |          0.415 |  −20 % |
| `g19` `tx-two` (read + update in `tx()`)   |                        — |          0.580 |          0.497 |  −14 % |

Each is about one fewer round trip's worth (0.08 to 0.25 ms) on a loopback connection; the
0.24 path, the control, moved by −4 to −5 %. `journal.cas` is now ×2.25 the 0.24 path (it was
a locked read, an entry read, and a write that must commit together; that is left as it is).
The other transaction paths of the engine (`journal.put` with entries, the cron `update`, a
signal commit with staged writes, `claimDueSleep` on a hit) take the same saving per
transaction; only `put-entries` and `cas` are timed here.

Single-statement calls: KV `get`/`set`/`delete`, `runs.append`, the lease claims and fenced
writes are within ±15 % of 0.11.1 either way, as is the control. No claim.

### Start-up (`g20-cold-start-store`)

_(Historical: okmodel 0.12 removed `preloadValidation()`, and okengine no longer calls it.)_
`preloadValidation()` ran once per client start, beside the connects (`elements/store/okmodel.ts`),
so it overlaps the connect and the migration-state check; `createTestApp` boots through the same
lifecycle. The probe now also times the first write on the engine client (`firstWriteMs`).
Milliseconds, median of 3 sessions of 10 fresh processes each, `okmodel` arm:

| Tree                 | listening |  boot | first request | first write | all three |
| -------------------- | --------: | ----: | ------------: | ----------: | --------: |
| 0.11.1               |      80.3 | 101.6 |          15.9 |         0.6 |     192.2 |
| 0.11.2, no preload   |      78.8 | 101.0 |          16.4 |         0.7 |     195.9 |
| 0.11.2, with preload |      66.7 |  93.5 |          14.6 |         0.6 |     174.6 |

**The preload moved nothing this bench can show.** The first write is 0.6–0.7 ms with or without it.
The boot and "all three" columns are lower with it, but "listening" is lower too (66.7 against 78.8 ms),
and that happens before `app.boot` runs and cannot depend on the preload: it is the size of the
session-to-session drift. The no-store control boots in 32.6, 26.3 and 29.2 ms in the three trees.

Why the first write does not gain: the engine's tables declare no validation rules, so OKModel's
validation engine is not on that write's path. A one-off check outside the repo (not committed; 4 to 6
fresh processes per arm, one local table) agrees: a table without rules showed a first write of
5.2–5.4 ms with and without the preload; a table with `.validate([...])` went from 6.9–8.7 ms to
6.3–7.2 ms, for a preload of about 1 ms that overlaps the connect. The call stayed in 0.11.2: it was cheap, it was
off the critical path, and it helped an app whose own tables validate. Its effect on the engine's own
start-up is nil. RSS after boot is 65.2 / 65.3 / 65.3 MB.
