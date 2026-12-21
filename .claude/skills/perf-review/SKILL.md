---
name: perf-review
description: >-
  Review one file or one pull request for performance: import cost and module
  graph, package shape and exports, hot paths listed in PERF.md, async and I/O,
  and data access. Every finding is tagged Recommended, Investigate or Avoid
  with its source and says how to measure it. Reports findings only; never
  blocks and never rewrites code by itself. Use when a PR touches src/, when
  asked to "check this file for performance", or before claiming a speedup.
  Pair with perf-bench to prove a finding.
---

# perf-review

Guiding principle: **measure selectively, optimize deliberately, keep the code simple.** Readability and maintainability are requirements, not a price for small gains. There are no universal bans here (closures, array chaining, `try/catch`, pooling and the like are not rules; see [rules/not-universal-rules.md](rules/not-universal-rules.md)).

## Read first

1. **`PERF.md`** in the repo root. It lists the hot paths, the benchmark for each, the platform baseline, the flag thresholds and what blocks. If it is missing, say so and run only the import and package checks.
2. The diff (`git diff origin/main...HEAD`) or the file you were given.

A file is a **hot path** only when PERF.md lists it, backed by a profile, a workload or a documented design reason. A loop, or user data passing through, does not make code hot. Every other file gets only the **Imports and module graph** and **Package shape** checks, plus **Async and I/O** and **Data access** where the code does that work.

## Categories

| Category        | Meaning                                                                           |
| --------------- | --------------------------------------------------------------------------------- |
| **Recommended** | Good practice, never mandatory.                                                   |
| **Investigate** | May signal a problem. Needs context or a measurement before any change.           |
| **Avoid**       | Shown to hurt in Bun or in our workload, with the measurement linked in the rule. |

A rule enters this skill only on evidence from our environment (Bun, JavaScriptCore, our workloads), not because an article lists it. Add one by writing `rules/<id>.md` with the same sections: category, bad and good code, how to measure, sources.

## Checks, in order

```
Task:
- [ ] 1. Read PERF.md. Note which changed files are hot paths.
- [ ] 2. Imports and module graph (every changed file)
- [ ] 3. Package shape (only if package.json or an export entry changed)
- [ ] 4. Hot-path checks (only files PERF.md lists)
- [ ] 5. Async and I/O; data access (where the code does that work)
- [ ] 6. Write the table. Say what you skipped and why.
```

**Imports and module graph:** [barrel-entry](rules/barrel-entry.md), [lazy-heavy-dependencies](rules/lazy-heavy-dependencies.md), [import-time-work](rules/import-time-work.md), [analyzable-import-paths](rules/analyzable-import-paths.md), [module-graph-growth](rules/module-graph-growth.md), [new-dependency](rules/new-dependency.md).

**Package shape:** [package-shape](rules/package-shape.md).

**Hot paths (PERF.md only):** [algorithm-first](rules/algorithm-first.md), [object-shape-stability](rules/object-shape-stability.md), [stable-value-types](rules/stable-value-types.md), [per-call-allocation](rules/per-call-allocation.md).

**Async and I/O:** [parallel-independent-awaits](rules/parallel-independent-awaits.md), [unbounded-concurrency](rules/unbounded-concurrency.md).

**Data access (OKModel, OKDriver, OKE stores):** [n-plus-one](rules/n-plus-one.md), [unbounded-list-queries](rules/unbounded-list-queries.md), [batch-round-trips](rules/batch-round-trips.md), [pool-and-cache-keys](rules/pool-and-cache-keys.md).

Cheap exact numbers come first: `bun run perf:l1` prints gzip bytes and the **build-graph** module count per export (a build-graph number, not what loads at runtime), new dependencies, and moves against `budgets.json`. Use them before reaching for a benchmark.

## Evidence before optimization

A finding in **Investigate** says how to measure it. A fix for it needs [`perf-bench`](../perf-bench/SKILL.md) numbers in the PR:

1. find the real bottleneck, 2. set a baseline, 3. change it, 4. benchmark old against new, 5. confirm the gain is meaningful and repeatable, 6. confirm readability and correctness held.

If any step fails, the simpler code wins and the finding is dropped. **Readability is never traded for an unmeasured gain.**

## Output

One table, nothing else rewritten:

| File          | Rule                                                | Category    | How to measure                           | Action       |
| ------------- | --------------------------------------------------- | ----------- | ---------------------------------------- | ------------ |
| `src/x.ts:42` | [n-plus-one](rules/n-plus-one.md)                   | Avoid       | count statements per operation in a test | fix now      |
| `src/y.ts:10` | [per-call-allocation](rules/per-call-allocation.md) | Investigate | `bun src/y.bench.ts`                     | follow-up PR |

Action is **fix now** (small, obviously correct, no measurement needed) or **follow-up PR** (needs `perf-bench` numbers). Finish with one line each for what was skipped and why (for example "no hot path touched, so hot-path rules were not applied").

Never block, never edit code, never open an issue from one finding.
