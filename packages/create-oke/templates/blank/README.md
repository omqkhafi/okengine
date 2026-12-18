# App (blank)

Local-first [okengine](https://oke.omqkhafi.dev) starter: Docker-first empty app with
`main.health` and Store/Vault wiring. This is a scaffold — add your domain Flows
and tables.

```bash
bun install
bun run dev       # or: bunx oke dev  — auto db push; asks once whether to seed
```

| Surface | URL |
| ------- | --- |
| Backend | http://127.0.0.1:6530 |
| Console | http://127.0.0.1:6533 |
| MCP | http://127.0.0.1:6535 |

## Try it

```bash
curl -s http://127.0.0.1:6530/health
```

Flow names in the `oke dev` log are stable (`main.health`, …) — never anonymous
`flow_1`.

## Included vs you build

| Ships ready | You still own |
| ----------- | ------------- |
| `main.health` + root welcome | your domain Flows and routes |
| an OKModel schema with the engine tables + seed stub | your tables, seed policy |
| stack Vault contracts | app secrets / `vault.config` as needed |
| `.github/workflows/ci.yml` (typecheck + test) | lint, docker, deploy when you need them |

## Layout

| Path | Role |
| ---- | ---- |
| `src/app.ts` | `oke({ name, secrets })` |
| `src/core.ts` | store (`db`, `shapes`) · vault re-exports |
| `src/vault.ts` | `APP_VAULT` contracts |
| `src/locales/` | English catalog (extra locales via `create-oke --locales`) |
| `src/db/schema.ts` | OKModel `schema({ casing: "snake", tables })` — add your tables |
| `src/db/seed/` | `oke db seed` stub |
| `src/db/migrations/` | versioned migrations (`oke db generate`) |
| `okmodel.config.ts` | where `okm` finds the schema and the migrations |
| `src/flows/main/` | root · health · `shapes.ts` contracts |
| `oke.config.ts` | local env · docker postgres (+ redis/s3/smtp); vault built-in |
| `.github/workflows/ci.yml` | `bun run typecheck` + `bun test` on push/PR |

## Add a table

```ts
// src/db/tables/notes.ts
import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const notes = table(
  "notes",
  {
    id: t.text().primaryKey().default(okid()),
    title: t.text(),
    createdAt: t.timestamptz().defaultNow(),
  },
  { tenancy: global("Notes") },
);
```

Add `notes` to `tables` in `src/db/schema.ts`. A Flow reads the typed client
with `const { notes } = fx.store(db)`, and a route takes its input from
`shapes.notes.insert`, `shapes.notes.key()` or `shapes.notes.filters(spec)`.
`oke dev` pushes the change; before a deploy run `oke db generate` and commit
the migration.

Switch mode anytime: `oke mode docker` then `oke dev` (or `oke dev --docker`).

## AI

Not baked into this starter. Re-run create-oke with `--ai`, or `oke ai setup`, to
add `drivers.ai` + models in `src/core.ts`.
