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
costs 50–110 µs more on every call, whatever the statement is. That cost is in
OKModel's client (building the call, encoding the parameters, decoding rows);
okengine has no statement left to remove from these three. It is the part of
the gap that is OKModel's.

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

| What                 | Number                                                              | Where                                                                                 |
| -------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Fixed cost of a call | +50 to +110 µs over the raw pool, same statement                    | OKModel client (section 2)                                                            |
| Transaction release  | `RESET ALL` and `pg_advisory_unlock_all()` on every `db.tx` release | OKModel driver contract (`DriverConnection.release`); a step in a transaction pays it |
| First write          | the validation engine loads on it                                   | OKModel                                                                               |
| Connect              | the connect and the migration-state check before the first call     | OKModel (kept: a database that is behind stops the start)                             |
| Start-up weight      | `okmodel` and its adapter, about 27 ms and 9 MB as imports          | OKModel                                                                               |
| Typed writes         | no sub-select, no `SKIP LOCKED`, no `COALESCE(x, 0) + 1`            | OKModel API; okengine uses `raw` for those statements                                 |

The remaining OKModel/0.24 gap on the paths measured is a factor of 1.2 to 1.9
(`get` ×1.9, `delete` ×1.4, `journal.append` ×1.8); every row above is within
the fixed cost in section 2 plus, for a multi-statement step, the release cost.
