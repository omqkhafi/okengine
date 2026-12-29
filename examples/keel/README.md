# Keel

Linear-shaped project-management example for okengine. Same domain vocabulary as
the Console seed (`keel`, teams, issues, cycles) — a real app, not a create-oke
template. `oke dev` attaches Console to Compose: Postgres, Redis, RustFS,
Mailpit, and Meilisearch.

GitHub and Slack ingest are stubs. They read vault contracts and create issues
from the payload. No outbound HTTP.

## Run

From the repo root:

```bash
bun run dev:keel
```

Or inside this directory:

```bash
bun run dev          # oke dev → Compose + app :6530 + Console :6533
oke db seed          # featured story (ENG / DES / SUP, Aria/Ben, ENG-184)
```

Seed is the featured story only — not the Console’s generated issue volume.

Dev vault fallbacks in `src/core.ts` let Docker boot without real keys. Copy
`.env.example` to `.env.local` only when you want to override them.

## Database roles

`okmodel.config.ts` declares five logins, one per kind of work:

| Role          | Variable               | Does                                      |
| ------------- | ---------------------- | ----------------------------------------- |
| `oke_migrate` | `MIGRATE_DATABASE_URL` | owns the schema, runs DDL                 |
| `oke_app`     | `DATABASE_URL`         | the runtime: DML only, under RLS          |
| `oke_console` | `CONSOLE_DATABASE_URL` | the Console's operator store and edits    |
| `oke_viewer`  | `VIEWER_DATABASE_URL`  | the Console's reads: read-only, under RLS |
| `oke_vault`   | `VAULT_DATABASE_URL`   | the built-in vault: its tables only       |

`oke dev` creates them on the local database. For any other database run
`okm roles apply --admin-env <NAME> --transfer-schema-ownership` once, as an admin login, then
`oke migrate`. The flag makes `oke_migrate` the owner of schema `public`. Before `oke migrate`,
grant it `CREATE` on the database (`grant create on database <db> to oke_migrate;`).

Keel's tables are in `public`. The engine's are in schema `oke`, and the Console's in
`oke_console`.

## Audit log

`src/db/schema.ts` passes Keel's 23 tables to `audit()`, so every insert, update and delete is
recorded in `oke.oke_audit` with who made it. Read it on the Console's **Audit** page, or in a
row's **History** tab. The app signs who it runs as with `OKE_CONTEXT_KEY` (32 bytes or more);
`oke dev` and `oke test` set it for you.

A database that already ran the earlier migrations needs `oke migrate --allow-protected` once:
migration `0009_audit-log` revokes `PUBLIC` from the audit functions.

## Tests

```bash
bun test             # createTestApp + docker derive
OKE_TEST_DOCKER=1 bun test   # also live `docker compose config` when a daemon is up
```

In-tree `oke test` (not the root `bun test` suite — `examples/**` is ignored
there). CI runs `bun run --cwd examples/keel test`.
