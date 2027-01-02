# Contributing to OKE

Thanks for helping. Drivers are the primary community contribution surface
(unified-theory §29). Everything else — kernel laws, the eight elements, the
ten exports — stays small on purpose.

Read [`AGENTS.md`](./AGENTS.md) before changing apps or this repo. Documentation
in `site/content/docs/` is authoritative. **If it is silent, stop and ask** in
the PR or an issue — do not invent behaviour.

## Workflow

The loop is issue → triage → branch → pull request → CI → review → merge → release.

Work sits on one board, [okengine](https://github.com/users/omqkhafi/projects/2), with a roadmap. Every issue and pull request carries the same metadata, and `pr-meta` enforces it.

### Issue types

| Type    | Use                                                       |
| ------- | --------------------------------------------------------- |
| Epic    | A feature that spans more than one pull request           |
| Feature | One pull request                                          |
| Bug     | Behavior that does not match the specification            |
| Task    | Work that is not a feature or a bug, including a docs gap |

Pick the matching form. Blank issues are off. Security reports go to [SECURITY.md](SECURITY.md). Feature ideas start in [Discussions → Ideas](https://github.com/omqkhafi/okengine/discussions/categories/ideas) and become an issue only after triage. Questions go to [Q&A](https://github.com/omqkhafi/okengine/discussions/categories/q-a).

### Epics and sub-issues

An Epic's sub-issues are the steps, one pull request each. When one step needs another, link them with GitHub's blocked-by relationship. A pull request closes a leaf issue (Feature, Bug, or Task). It does not close an Epic. The Epic closes when its sub-issues close.

### Ready

An item is Ready when the body has acceptance points and the item has all of:

- a type
- Priority (P0–P3)
- Size (XS–XL)
- a milestone

Until then it stays in Triage. Backlog means it is accepted and not Ready.

### Branches

Branch from `main`. Name the branch `type/short-name`, for example `feat/pluggable-decider` or `chore/github-workflow`.

`main` is the default branch and the only one to work from. The branch `release` is what the docs site is built from: the `Deploy site` workflow moves it, so never commit to it. Every pull request targets `main`, and version tags (`v*`) are cut from it. Do not push directly to `main`. A feature branch squashes into `main`, and its `Closes #N` closes the issue when it merges.

### Pull requests

The title is `type(scope): summary`. A breaking change uses `type(scope)!: summary` and the `breaking` label, with a before/after snippet under the 💥 heading.

Exactly one `type:` label, and it matches the title:

| Title      | Label            |
| ---------- | ---------------- |
| `feat`     | `type: feature`  |
| `fix`      | `type: fix`      |
| `docs`     | `type: docs`     |
| `refactor` | `type: refactor` |
| `perf`     | `type: perf`     |
| `test`     | `type: test`     |
| `chore`    | `type: chore`    |

At least one `area:` label. Path matches are applied by the labeler; add one when the paths are not mapped.

The body contains `Closes #N`, or `Refs #N` when the pull request is only part of the issue. The issue is a leaf, it is on the board, and its milestone is the pull request's milestone.

Milestones are the release trains. `0.24` is pluggable deciders. `0.25` is images in decisions. The pull request milestone is the train the change ships in.

`changelog.md` needs an entry under `## Unreleased`, except for `type: chore`, `type: test`, and `type: docs`.

A pull request into `main` is squash. The commit title is the pull request title and the body is the description, and the head branch is deleted. Rebase and merge commits are off.

### Board

| View            | What it shows                                                  |
| --------------- | -------------------------------------------------------------- |
| Board           | Open items, columns by Status, grouped by Priority             |
| Current release | Open items in the newest milestone, grouped by Epic            |
| Roadmap         | Epics by start and target date, grouped by Release             |
| Triage          | Status is Triage, or Priority, Size, or a milestone is missing |
| My work         | Assigned to you, and In progress or In review                  |

A new item starts in Triage. An open pull request moves its issue to In review. Done means the issue is closed. Issues close when their pull request merges into `main`, and that close moves them to Done. Done items are archived after 14 days.

### Release

`bun run bump` promotes `## Unreleased` into `## vX.Y.Z`. The release is a normal pull request into `main`. After it merges, tag `main` with `v*`. Pushing the tag opens the GitHub Release from that section and closes the matching milestone. npm and JSR publish from the release workflow on that tag, not from a pull request.

### Docs site

The site ([oke.omqkhafi.dev](https://oke.omqkhafi.dev)) shows the newest release, not `main`. When the release workflow succeeds, `Deploy site` (`.github/workflows/deploy-site.yml`) builds the image from the tag's commit, pushes it to `ghcr.io/omqkhafi/okengine-site`, and asks Dokploy on our server to pull and run it. A merge to `main` and a pull request publish nothing and get no preview. A docs fix therefore goes live with the next release. To publish a tag by hand or go back to an older one, see [`site/README.md`](site/README.md#publishing).

## Propose a change

1. Open an issue (or draft PR) describing the documentation gap.
2. Prefer a **driver** or **image recipe** over a new concept. New
   infrastructure must bind to an existing element — never a ninth element.
3. Name drivers after **protocols / standards**, not vendors (`postgres`,
   `redis`, `s3`, `smtp` — never `neon`, `minio`, `dragonfly` as driver ids).
   Vendor choice lives in `images`.
4. Keep world access behind `fx`. Direct `node:` / `fetch` / vendor SDKs in
   flow bodies are defects.

## What a PR needs to pass

Before opening a pull request, run the quick check. It takes minutes and needs the Bun in `.bun-version` (a cloud session installs it with `.claude/hooks/session-start.sh`):

```bash
bun run ci:quick
```

It plans from what you changed since `origin/main`, committed or not, with the same planner as CI (`scripts/ci/plan.ts`): lint, format, `bun run deps:check` (every imported package, adapter drivers included, is in `package.json`), `bun run drizzle:check`, the text scans, typecheck when TypeScript, `tsconfig` or dependencies changed, and the selected test files. Postgres and Redis suites run when `OKE_TEST_POSTGRES_URL` or `OKE_TEST_REDIS_URL` is set and are listed as skipped otherwise. The site build and the `pack` and `starters` jobs are listed and left to CI. Timing measurements do not belong in test files CI gates on; put them in a `*.bench.ts` file (mitata, see the `perf-bench` skill) and list it in [`PERF.md`](PERF.md) if it covers a hot path. `bun run bench` runs the benches by hand; the report-only `perf-report` job runs the one a pull request's hot path needs.

One local pre-push gate from the repo root (Bun `>=1.5.0`):

```bash
bun run ci
```

| Check     | What it runs                   | Enforces                                                                                                                              |
| --------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Format    | `bun run fmt:check`            | `bun fmt --check` (Bun built-in, reads `.oxfmtrc.json`)                                                                               |
| Lint      | `bun run lint`                 | `bun lint --type-aware` (Bun built-in, reads `.oxlintrc.json`; the gate is errors only)                                               |
| Typecheck | `bun run typecheck`            | root + create-oke `tsc --noEmit`                                                                                                      |
| Tests     | `bun test`                     | Behaviour + create-oke unit tests                                                                                                     |
| Postgres  | `bun run test:postgres`        | Suites that need a server, on `OKE_TEST_POSTGRES_URL` (CI only; not part of `bun run ci`)                                             |
| Budgets   | `bun run budgets -- --dry-run` | AGENTS caps fail; moves against `budgets.json` print as `[flag]` and never fail                                                       |
| Gate      | `bun run gate`                 | Doc staleness, removed-driver, error registry, codemods, publish pack/JSR dry-run (`PUBLISH_GATE=1`), `check:starters` (needs Docker) |
| Site      | `bun run site:build`           | Docs site Next build                                                                                                                  |

### What a pull request runs

A pull request runs targeted checks, not the whole table. The `changes` job runs `scripts/ci/plan.ts` and its job summary says what runs, what is skipped, and why.

| Job          | Runs when                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `lint · fmt` | Always: lint, format, dependency and Drizzle checks, and the text scans                                                              |
| `typecheck`  | TypeScript, `tsconfig` or dependencies changed                                                                                       |
| `test`       | Selected test files, in as few jobs as keep each short                                                                               |
| `postgres`   | A selected test needs a server: only those suites, on PostgreSQL 18                                                                  |
| `redis`      | A selected test needs Redis: only those suites                                                                                       |
| `pack`       | Shipped source, `package.json` or a starter changed: tarball contents and publish dry-run                                            |
| `starters`   | `packages/create-oke`, `src/cli`, `src/tables` or `package.json` changed: each starter from the tarballs, up to a reloaded `oke dev` |
| `site`       | `site/`, `docs/`, or something the site imports or reads changed                                                                     |
| `ci`         | Always, last. It is the required check: every job above passed or was left out by the plan                                           |

The selected test files are the changed ones, those beside a changed source file, those that import a changed file within two steps (not passing through a barrel or a shared test helper), and those that read a changed repo file as data. A test that reads repo files declares it in `scripts/ci/inputs.ts`; `scripts/ci/plan.test.ts` fails when it does not. Every test runs, still on one Postgres major, when `.bun-version`, `bunfig.toml`, the test preload or a runtime dependency changed, when the diff cannot be computed, or when a source file is outside the known folders or is shipped code no test reaches.

The full run, every job on PostgreSQL 15 to 19, happens on a `v*` tag (`release.yml` calls `ci.yml`) and by hand: Actions → CI → Run workflow, with a reason. Run it on `main` before tagging a release. There is no nightly run, and a push to `main` starts nothing.

`budgets` stays local-only; its absolute caps run in the tests. `perf-report` is report-only: it writes size, build-graph module, dependency, and (when a [`PERF.md`](PERF.md) hot path changed) benchmark numbers to the job summary, is never a required check, and never blocks a merge. The pull request checklist is `bun run check`. `pr-meta` (its own workflow, `pr-meta.yml`) checks the title, labels, milestone, linked issue, and changelog, and is the only check that a title, body, label, or milestone edit starts again. See [Workflow](#workflow).

`bun run test:postgres` runs every test file that reads `OKE_TEST_POSTGRES_URL` (found by `scripts/postgres-suites.ts`; `bun scripts/postgres-suites.ts` lists them) against a server you start, for example `docker run -d -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16` with `OKE_TEST_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres`. Without the variable those cases skip. CI runs the suites the plan picks in `postgres · <major>` jobs (18 on a pull request, 15 to 19 in a full run), where `CI` makes a missing, unreachable, or wrong-major server a failure. A suite that leaves tables behind or drops the `public` schema takes its own database with `isolatedPostgres()` from `src/tables/test-helpers.ts`.

`bun run test:redis` does the same for the files that read `OKE_TEST_REDIS_URL` (found by `scripts/redis-suites.ts`), against a server you start, for example `docker run -d -p 6379:6379 redis:7` with `OKE_TEST_REDIS_URL=redis://127.0.0.1:6379`. Without the variable the real-server cases skip and the in-memory fakes still run. The two-process suite also needs `OKE_TEST_POSTGRES_URL`. CI runs the picked ones in the `redis` job.

## Writing a driver

See [`docs/guides/writing-a-driver.md`](./docs/guides/writing-a-driver.md) for a
complete worked example against the real ClickHouse **runs** driver contract.

## Package surface

Published packages:

- `okengine` — framework (`oke` CLI)
- `create-oke` — scaffold CLI

Notes starters live in `packages/create-oke/templates/{standard,advanced}`. Do
not expand the ten public exports without a spec change.
