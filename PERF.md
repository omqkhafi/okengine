# PERF.md — performance facts for okengine

Guiding principle: **measure selectively, optimize deliberately, keep the code simple.** Readability and maintainability are requirements, not a price for small gains. The simplest code that meets the need wins.

This file holds okengine's own performance facts. The shared method lives in two skills that read this file first: [`perf-review`](.claude/skills/perf-review/SKILL.md) (find problems) and [`perf-bench`](.claude/skills/perf-bench/SKILL.md) (prove them). The report-only CI job `perf-report` reads the **Hot paths** table below.

Source of truth: the performance standards report (Claude Doc), <https://claude.ai/artifact/REGtJ892faCNBooQEfMgiY>.

## Hot paths

A file or function is a hot path only when a profile, a workload, or a documented design reason backs it. A loop, or user data passing through, does not make code hot. The `perf-report` job reads this table: when a PR touches a file listed here, it runs the bench in the same row, base against PR, on the same runner (Level 2). Rows must keep the exact column order. A `Files` cell lists repo-relative paths in backticks; a path ending in `/` matches the whole directory.

| Files                             | Function | Why it is hot                                                                                                                                                           | Bench                   | Platform baseline     |
| --------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------- |
| `src/okid.ts`, `src/okid-pool.ts` | `okid()` | Design reason: every row, run, request, job and API-key id is minted by it, per call. Profiled and reworked in #123 (per-call allocation, 21 string `+=`, lazy-require) | `bun src/okid.bench.ts` | `crypto.randomUUID()` |
| `src/okid-extended.ts`            | `okid()` | The options path of the same function; #123 cached its module and alphabets                                                                                             | `bun src/okid.bench.ts` | `crypto.randomUUID()` |

### Candidates, not approved

These are the areas most likely to matter. None is a hot path yet: each needs a profile, a workload, or a design reason written into the table above first.

| Area                | Where to look                | Existing bench (run by hand)                          |
| ------------------- | ---------------------------- | ----------------------------------------------------- |
| Routing             | `src/kernel/router.ts`       | `src/kernel/routing-budget.bench.ts` (p99 gate input) |
| Request processing  | `src/kernel/`                | none                                                  |
| Serialization       | `src/kernel/`, `src/client/` | none                                                  |
| Cold start          | `src/runtime/`               | `src/runtime/cold-start.bench.ts`                     |
| AoT compiler output | `src/compiler/`              | `src/compiler/aot.bench.ts`                           |
| Run queries         | `src/runs/`                  | `src/runs/query.bench.ts`                             |

## Levels

| Level | When                                      | What                                                                                                                  | Where                                         |
| ----- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 1     | every pull request                        | gzip bytes and build-graph module count per export, runtime dependencies, package shape, moves against `budgets.json` | `perf-report` job summary (`bun run perf:l1`) |
| 2     | only when the PR touches a hot path above | the bench in that row, base and PR on one runner, interleaved paired rounds, median and spread                        | `perf-report` job summary (`bun run perf:l2`) |
| 3     | by hand                                   | CPU profile (`--cpu-prof-md`), long benchmark runs, noise measurement on `main`                                       | `perf-profile` workflow, `workflow_dispatch`  |

Timing never blocks a merge. A flag is a prompt to look, and a confirmed regression becomes a follow-up pull request. A skipped step is printed with its reason.

`perf-report` is `continue-on-error: true` and is **not** a required check. Output goes to the job summary only.

## What blocks and what reports

| Check                                                                                        | Policy      |
| -------------------------------------------------------------------------------------------- | ----------- |
| Correctness and contract tests, package tarball contract (`bun run gate`)                    | Blocking    |
| Purity checks, `bun run deps:check`                                                          | Blocking    |
| Absolute size caps: kernel edge, client, Console (`src/*/budget.test.ts`, `bun run budgets`) | Blocking    |
| Move against `budgets.json` (export, plugin, driver rows; the 2× ceiling on absolute rows)   | Report-only |
| Build-graph module count trends                                                              | Report-only |
| Cold start and other timing                                                                  | Report-only |
| Hot-path benchmarks                                                                          | Report-only |

Why the stored-baseline checks report: `budgets.json` is refreshed only at release (`bun run budgets`), so between releases a check against it fails for work that has already merged. On the day this file was written, `bun run budgets` on `main` printed 32 `FAIL` rows against the 0.24.1 snapshot with every absolute cap still green.

## Flag thresholds

A metric is flagged only when it passes **every** condition in its row. A shrinking number is reported, never flagged. The constants live in [`scripts/perf/thresholds.ts`](scripts/perf/thresholds.ts) and `src/release/limits.ts`; change them there and here together.

| Metric                                          | Flag when                                                                           | Why                                                                      |
| ----------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Bytes per export (gzip), against `budgets.json` | growth over 256 B **and** over 2% (the larger of the two)                           | small files are not flagged for a few bytes, large ones not for under 2% |
| Build-graph module count per export             | growth of 3 or more modules **and** over 5%                                         | small moves come from internal file splits                               |
| Runtime dependencies                            | any new `dependencies` entry against the base branch                                | each one is a long-term cost to review                                   |
| Absolute row with headroom (cold start, …)      | reaches 2× its `budgets.json` value while still under its cap                       | one noisy run has printed about 2×, so the probe confirms first          |
| Hot-path timing (Level 2)                       | median change beyond 5% until the suite's own noise is measured, then 3× that noise | calibrated per suite                                                     |

Module count is a **build-graph** number (Bun metafile inputs for one bundled export). It says how much code a bundler pulls in, not what loads at runtime. `budgets.json` has no module counts until the next `bun run budgets`, so until then the report prints the count without a delta.

Tarball size and contents are checked by `bun run gate` (`scripts/check-pack.ts`, blocking). `perf-report` does not rebuild `dist/` only to report it.

## Suite noise

Not measured on a CI runner yet. The only suite today is `src/okid.bench.ts`. Run `perf-profile` with target `noise` on `main` and write the figure below; Level 2 then flags at 3× it.

| Suite               | Noise on `main` (CI runner) | Date |
| ------------------- | --------------------------- | ---- |
| `src/okid.bench.ts` | not measured                |      |

Why the 5% default is only a placeholder: on the shared container this file was written in, the **same commit** compared with itself (3 paired rounds, Level 2) moved the 100-id batch by +12% and +22% and the single `okid()` call by +1.5%. Three repeated runs of the suite differed by 26% to 56% (max − min over median) per benchmark. A runner will be quieter, but never assume it.

## Level 1 time budget

Target: about one minute for the whole job, checkout and install included. The job prints its own wall time in the summary. Measured:

| Date       | Where                                | Level 1 measurement | Checkout to last step | Whole job, runner setup and teardown included |
| ---------- | ------------------------------------ | ------------------- | --------------------- | --------------------------------------------- |
| 2026-12-21 | `ubuntu-24.04`, first run on PR #125 | 4.0 s               | 16 s                  | 23 s                                          |

Level 2 adds about 10 s per round of each side (`src/okid.bench.ts`), only when a hot path changed.
