---
name: perf-bench
description: >-
  Write and run a benchmark that answers one performance question cheaply: with
  mitata, against a platform baseline and an absolute or representative
  workload, base against PR on the same machine in interleaved paired runs,
  reporting the median and the spread. Use when a hot path is added or changed,
  when something feels slow, or when a PR claims a speedup. Never asserts a
  timing in a test. Reads PERF.md first.
---

# perf-bench

Guiding principle: **measure selectively, optimize deliberately, keep the code simple.** One question per session, and only the measurements that answer it. Stop after **15 minutes** and note in the PR what is still open.

## Read first

`PERF.md`: the hot-path table (which bench covers which file), the platform baseline for each, the thresholds, and the suite noise if it has been measured. If the change touches no listed hot path, say so; a benchmark is then optional and nothing here is required.

## Workflow

```
Task:
- [ ] 1. State the question in one sentence ("does okid() still cost under X ns per call?")
- [ ] 2. Take the cheap exact numbers first (bytes, build-graph module count, round trips)
- [ ] 3. Write or reuse a mitata bench: absolute first, platform baseline second
- [ ] 4. Run base and PR on one machine, paired and interleaved
- [ ] 5. Report median and spread; compare against the threshold in PERF.md
- [ ] 6. Say what was skipped and why
```

### 2. Cheap exact numbers

Prefer a count over a time. `bun run perf:l1` gives gzip bytes and the build-graph module count per export. For OKModel and OKDriver, count round trips per operation with a counting driver. These are deterministic, so a test can assert them. A time cannot.

### 3. Write the bench with mitata

Put it in a `*.bench.ts` file (never `*.test.ts`) and list it in PERF.md. [mitata](https://github.com/evanwashere/mitata) runs on Bun. See [templates/example.bench.ts](templates/example.bench.ts) and the real one, `src/kernel/ids.bench.ts`.

- **Absolute first.** Measure ns per call on a **representative workload** (the call shape callers use, a batch the way a row insert makes one). A good ratio alone does not prove good real-world speed.
- **Platform baseline second.** The closest built-in doing similar work: `crypto.randomUUID()` for ids, `JSON.parse` for parsers, `TextDecoder` for codecs, a raw `Bun.SQL` or socket call for drivers. Put it in the same group with `.baseline(true)` so mitata prints the ratio.
- Wrap every result in `do_not_optimize(...)` so the engine cannot drop the work. Let mitata warm up. Emit JSON with `run({ format: { json: { debug: false, samples: false } } })` behind a `--json` flag; `perf-report` Level 2 reads that.

### 4. Compare base and PR

Same machine, a small number of **paired, interleaved** rounds (base then PR, then PR then base, so order and warm-up do not favor a side). Use the same bench file on both trees; only the code under test differs. `bun run perf:l2` does exactly this for a PERF.md hot path (`PERF_BASE_SHA=<base> PERF_CHANGED_FILES=<file> bun run perf:l2`, `PERF_ROUNDS` sets rounds, default 5).

Run more rounds, and a bootstrap interval or a rank test, **only** when the first result is large or unclear.

### 5. Report

Median and spread (min to max) per side, the change, and the ratio to the platform baseline. A change is flagged only beyond the threshold in PERF.md (5% until the suite's own noise is measured, then 3× the noise). A shrinking number is reported, never flagged. One run is never a result: shared machines vary a lot (see the noise figures in PERF.md).

## Never

- **Never assert a timing in a test.** Timing goes to the report. Assert a count (work done, round trips, bytes) instead.
- Never force `fullGC()` to refresh a heap number.
- Never trust a single layout or a single run.

## Memory

| Need                                              | Use                                                                                                                       |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Cheap check of the heap after the last collection | `heapSize()` from `bun:jsc`. It reflects the last GC only, leaves out allocations since, and is not total process memory. |
| Whole-process memory                              | `process.memoryUsage()`                                                                                                   |
| Deep investigation of live objects                | `heapStats()`. It walks the whole heap and is much slower; its counts are live objects after GC, not an allocation rate.  |

## Deep tools (only on demand, Level 3)

`bun --cpu-prof-md <file>` writes a grep-friendly markdown CPU profile; `--heap-prof-md` does the same for the heap. For a function that keeps falling out of optimized code, read `numberOfDFGCompiles` and `reoptimizationRetryCount` from `bun:jsc`. The manual `perf-profile` workflow runs these in CI (`noise` measures a suite's own noise on `main`).

## Sources

- [mitata](https://github.com/evanwashere/mitata): `do_not_optimize`, GC control, JSON output, runs on Bun.
- [Bun benchmarking docs](https://bun.com/docs/project/benchmarking): mitata, `--cpu-prof-md`, `bun:jsc` heap stats.
- [Software microbenchmarking in the cloud (Laaber, Scheuner, Leitner)](https://research.chalmers.se/en/publication/?id=511491): same instance, random order, finds slowdowns of 10% or less.
- [Virtual machine warmup blows hot and cold (Barrett, Tratt et al.)](https://arxiv.org/abs/1602.00602v6): report the spread, not one peak number.
- [Producing wrong data without doing anything obviously wrong (Mytkowicz et al.)](https://sape.inf.usi.ch/publications/asplos09): randomize setup, never trust one layout.
- [Benchmarks in CI without noise (CodSpeed)](https://codspeed.io/blog/benchmarks-in-ci-without-noise): shared runners vary about 2.7%; why timing is report-only.
