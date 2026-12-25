# OKE — Agent Contract

One law. Eight elements. One contract. The backend model stays small; operational surfaces are derived from it instead of maintained separately.

This file is loaded by every later session. It prevents drift. Product documentation lives in `site/content/docs/`. **If the documentation is silent, stop and ask.**

## The one law

Every backend behavior is a Flow:

```text
on(Trigger) → Effects
```

There are no separate species called endpoints, handlers, consumers, jobs, subscribers, or workflows. There is one species — the **Flow** — and triggers are typed values.

## The eight elements

| Element     | Essence                                         |
| ----------- | ----------------------------------------------- |
| **Flow**    | behavior                                        |
| **Signal**  | data in motion                                  |
| **Store**   | data at rest (`sql` · `kv` · `files` · `index`) |
| **Clock**   | time                                            |
| **Gate**    | permission to act                               |
| **Vault**   | protected knowledge                             |
| **Channel** | reaching humans                                 |
| **AI**      | reaching machine intelligence                   |

An element earns its place only if it has irreducible physics. New infrastructure becomes a new **driver** for an existing element — never a ninth element.

## Core programming vocabulary

```typescript
import { on, flow, call, signal, store, clock, gate, vault, channel, ai, plugin } from "okengine";
```

That is the core programming vocabulary. Everything else is derived.

**Invoke contracts** (`in` / `out` / `errors`) are authored on the exposure — `http.*(path?, { … })`, `call(name, { … })`, or `mcp.tool(name, { … })` — not on `flow()`. **Emit schemas** live on Signal / Channel templates. Flow is behavior (`do` + runtime options) only.

## Governing rule

> **Adopt, don't reinvent; bind natively; name drivers after protocols.**

- Never rebuild software that already exists at high quality.
- Bind through the runtime's native clients (`Bun.sql`, `bun:sqlite`, `Bun.redis`, `Bun.S3`, …) — not reimplementations, not npm client wrappers when a native client exists.
- Name drivers after **protocols / standards**, not vendors (`postgres`, `redis`, `s3` — never `neon`, `dragonfly`, `minio` as driver ids). Vendor choice lives in `images`, keyed by role.

We build only what genuinely does not exist: the effect system, the Manifest and its derivations, the Console, the AoT compiler, the plugin engine, and thin adapters from eight elements to real software.

## The fx rule

**All world access goes through `fx`. No exceptions.**

A direct `node:` import (or any other side-channel I/O) in element or flow code is a **defect**. `fx` is the single door to the outside world; effects are inferred from what a Flow touches through it. Deterministic tests, least privilege, cache invalidation, live queries, and durability all depend on this invariant.

## AI

- `fx.ask` runs a prompt (repair, budgets). `fx.run` runs an agent (`maxSteps`, `maxCostPerRun`, `stopReason`). `fx.decide` runs a decision.
- A tool with `approval` requires `durable: true`. Resolve it in the Console or on the approval routes. Do not resolve it from MCP.
- Stream with `return fx.json.stream(fx.run(agent, input, { stream: true }))`. Follow with `GET /agent/runs/:runId/events` (`Last-Event-ID`). Client: `okengine/client/agent`. React: `useAgentRun`.
- `fx.decide` names a decider and `otherwise` (a Gate, or `"abstain"`). A Gate parks only inside a durable non-HTTP Flow (emit to a consumer). Autonomy is that decider's certificate in `oke-decisions.lock.json` (`oke decide certify` / `oke decide promote`). Prompt evals stay on `oke eval`.

## Ports

| Port     | Surface              |
| -------- | -------------------- |
| **6530** | Backend              |
| **6533** | Console              |
| **6535** | MCP                  |
| **6536** | Docs MCP (read-only) |

Mnemonic: O·K·E = 6·5·3.

## Budgets

| Budget                | Limit   |
| --------------------- | ------- |
| Kernel (edge profile) | < 17 kB |
| Client runtime        | < 6 kB  |
| Cold start on Bun     | < 75 ms |
| p99 routing overhead  | < 1 ms  |

An absolute cap fails the build. A move against the last committed `budgets.json` value is a report-only flag, never a failure: an export, plugin, or driver past max +256 B or +2%, a build-graph module count up by 3 and 5%, a new runtime dependency, or an absolute sample that reaches 2× its stored value while still under its cap (cold start today). The `perf-report` CI job prints the flags in its job summary. [`PERF.md`](PERF.md) lists the hot paths, the thresholds, and what blocks; the `perf-review` and `perf-bench` skills in `.claude/skills/` read it first. Claims we cannot measure, we do not make.

After changing `src/kernel/`, `src/client/`, `src/compiler/`, `src/validation/`, or `src/release/limits.ts` / `measure.ts`, run `bun run budgets:core` (kernel edge + client gzip) before claiming done. Do not raise the published 17 kB / 6 kB caps without a measured before/after and an Unreleased changelog note; prefer lazy-loading off the edge graph.

## Package shape

Published packages:

- `okengine` — framework. Subpath exports: `.`, `./client`, `./test`, `./config`, `./auth`, `./plugins`, `./drivers/*`. `"sideEffects": false`. CLI binary: `oke`.
- `create-oke` — scaffold CLI (`bunx create-oke@latest <name>`). Lives in `packages/create-oke` and ships starters from `packages/create-oke/templates/{blank,shorter}`.

Engine: Bun `>=1.5.0`.

## Documentation authority

| Surface      | Path                            |
| ------------ | ------------------------------- |
| Understand   | `site/content/docs/understand/` |
| Elements     | `site/content/docs/elements/`   |
| Client       | `site/content/docs/client/`     |
| Reference    | `site/content/docs/reference/`  |
| AI Resources | `site/content/docs/ai/`         |
| Manifest     | `manifest.v1.schema.json`       |

**If the documentation is silent, stop and ask.**

## GitHub workflow

Branch from `main` with `type/short-name`; pull requests target `main`. Never commit on `main`, and never merge. A pull request closes a leaf issue (Feature, Bug, or Task), not an Epic. The title is `type(scope): summary`, with one `type:` label, at least one `area:` label, a milestone, and `Closes #N` (or `Refs #N`). The loop, Ready, and the board are in [CONTRIBUTING.md](CONTRIBUTING.md).

## After every implementation

Before claiming work done: run [`.agents/skills/oke-ship`](.agents/skills/oke-ship/SKILL.md) — append notes to `changelog.md` under `## Unreleased` (never under a shipped `## v…` section), and update site docs via [`.agents/skills/oke-docs`](.agents/skills/oke-docs/SKILL.md) for any user-facing surface. Version bump is separate: `bun run bump` promotes Unreleased into the next `## vX.Y.Z`. Before that bump, run [`.agents/skills/oke-perf`](.agents/skills/oke-perf/SKILL.md).

Before opening a pull request run `bun run ci:quick` (lint, format, dependency check, Drizzle check, text scans, and the typecheck and tests your change needs). A pull request runs the same targeted plan (`scripts/ci/plan.ts`); the full run happens on a release tag, or by hand with a stated reason before one. It needs the Bun in `.bun-version`; a cloud session installs it from `.claude/hooks/session-start.sh`. Do not put wall-clock ratios or latency limits in a test file that CI gates on: assert a deterministic count, or put the measurement in a `*.bench.ts` file that `bun run bench` runs. A package you import must be in `package.json`; `bun run deps:check` fails when it is not.

Do **NOT** run `bun run ci` automatically after finishing an implementation. Only run `bun run ci` when the user explicitly requests it.

Dependency bumps (one package, one `package.json`, or all): [`.agents/skills/oke-deps`](.agents/skills/oke-deps/SKILL.md).
