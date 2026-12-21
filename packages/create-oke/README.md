# create-oke

Scaffold an [okengine](https://www.npmjs.com/package/okengine) app.

```bash
bunx create-oke@latest my-app
cd my-app
oke dev
```

On a TTY, create-oke opens a Clack wizard:

1. Project name (a path that already exists and is not empty is rejected)
2. **Starter** — `blank` (empty app) or `shorter` (a finished URL shortener)
3. **Recommended defaults** · **Customize** (drivers, AI, locales, PgDog, proxy;
   saved to `~/.oke/create-defaults.json`) · **Reuse previous settings** (only
   when settings are saved for that starter)
4. Install dependencies and start `oke dev`?

Pass `--yes` for non-interactive recommended defaults (zero prompts).

| Port    | What                |
| ------- | ------------------- |
| `:6530` | your app            |
| `:6533` | Console             |
| `:6535` | MCP (live Manifest) |

```bash
bunx create-oke@latest my-app --template blank
bunx create-oke@latest my-app --template shorter
bunx create-oke@latest my-app --yes
bunx create-oke@latest my-app --ai      # force AI model wizard before install
bunx create-oke@latest my-app --no-ai
```

Both starters are Docker-first (Postgres · Redis · S3 · SMTP); tests run on
PGlite and memory drivers. `--sql postgres` is the only SQL driver and the
default.

Tables are [OKModel](https://oke.omqkhafi.dev/docs/elements/store) tables:
`src/db/schema.ts` (plus `src/db/tables/` in `shorter`) and `okmodel.config.ts`,
which tells `okm` where the schema and `src/db/migrations/` live. Local
`oke dev` pushes schema changes and asks once whether to seed; for production
run `oke db generate` and commit the migration. Compose stack passwords are
generated and preserved per project (built-in vault needs no extra container).
Both starters include `.github/workflows/ci.yml` (typecheck + `bun test` on
push/PR).

Every scaffold writes an `AGENTS.md` so coding agents know the OKE contract
(`--no-agents-md` to skip).

## Registries

| Registry  | Package                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------- |
| npm (CLI) | [`create-oke`](https://www.npmjs.com/package/create-oke) — use this with `bunx`                         |
| JSR       | [`@omqkhafi/create-oke`](https://jsr.io/@omqkhafi/create-oke) — same sources; prefer npm for the binary |

Requires **Bun ≥ 1.5.0**. Docs: [oke.omqkhafi.dev](https://oke.omqkhafi.dev) · [handbook](https://oke.omqkhafi.dev/docs).
