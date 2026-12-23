<p align="center">
  <picture>
    <source
      media="(prefers-color-scheme: dark)"
      srcset="https://shieldcn.dev/header/grid.svg?title=okengine&subtitle=One+law.+Eight+elements.+One+contract.&logo=https://raw.githubusercontent.com/omqkhafi/okengine/main/site/public/logo/OKE-W.svg&theme=zinc&size=banner&mode=dark&font=geist&align=left"
    />
    <img
      alt="okengine — One law. Eight elements. One contract."
      src="https://shieldcn.dev/header/grid.svg?title=okengine&subtitle=One+law.+Eight+elements.+One+contract.&logo=https://raw.githubusercontent.com/omqkhafi/okengine/main/site/public/logo/OKE-B.svg&theme=zinc&size=banner&mode=light&font=geist&align=left"
      width="750"
    />
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/okengine"><img alt="npm" src="https://shieldcn.dev/npm/okengine.svg?size=sm&variant=outline" /></a>
  <a href="https://jsr.io/@omqkhafi/okengine"><img alt="JSR" src="https://shieldcn.dev/jsr/@omqkhafi/okengine.svg?size=sm&variant=outline" /></a>
  <a href="https://www.apache.org/licenses/LICENSE-2.0"><img alt="Apache-2.0" src="https://shieldcn.dev/npm/license/okengine.svg?size=sm&variant=outline" /></a>
  <a href="https://bun.sh"><img alt="Bun >=1.5.0" src="https://shieldcn.dev/badge/Bun-%3E%3D1.5.0.svg?logo=bun&size=sm&variant=outline" /></a>
  <a href="https://github.com/omqkhafi/okengine/actions"><img alt="CI" src="https://shieldcn.dev/github/ci/omqkhafi/okengine.svg?size=sm&variant=outline" /></a>
  <a href="https://github.com/omqkhafi/okengine/commits"><img alt="last commit" src="https://shieldcn.dev/github/last-commit/omqkhafi/okengine.svg?size=sm&variant=outline" /></a>
</p>

<p align="center">
  <em>Modern backends became a pile of disconnected systems. One law collapses them — client, Console, and infra derived from one contract. Yours to host.</em>
</p>

<p align="center">
  <a href="https://oke.omqkhafi.dev"><strong>Docs</strong></a> ·
  <a href="https://oke.omqkhafi.dev/docs"><strong>Handbook</strong></a> ·
  <a href="https://oke.omqkhafi.dev/llms.txt"><code>llms.txt</code></a> ·
  <a href="https://www.npmjs.com/package/create-oke"><code>create-oke</code></a>
</p>

> [!WARNING]
> **Early development (`v0.x`) — not production-ready.**
>
> APIs, drivers, and tooling can change quickly, including **breaking changes**, until an initial stable release. Use for exploration and feedback — **not** production workloads yet.

## Install

Requires [Bun](https://bun.sh) `>=1.5.0`.

```bash
bunx create-oke@latest my-app                      # scaffold (recommended)
bun add okengine                                   # framework + `oke` CLI
bun install -g okengine                            # global `oke` on PATH
bunx jsr add @omqkhafi/okengine                    # JSR — library API only
```

## Quick start

```bash
bunx create-oke@latest my-app
cd my-app
oke dev
# or: oke mode docker && oke dev   # compose infra · app on host Bun
```

| Port    | Surface                                     |
| ------- | ------------------------------------------- |
| `:6530` | App                                         |
| `:6533` | Console                                     |
| `:6535` | MCP (live Manifest)                         |
| `:6536` | Docs MCP (handbook search/fetch, read-only) |

Mnemonic: **O·K·E = 6·5·3**.

The starter already exports a health Flow — change it and save; App and Console update from the same Manifest:

```typescript
// src/flows/main/shapes.ts
import { z } from "zod";

/** Liveness payload for `GET /health`. */
export const HealthOut = z.object({
  ok: z.literal(true),
});

// src/flows/main/health.ts — folders are the URL: `main/health.ts` → GET /health
import { on, flow, http } from "okengine/http";

import { HealthOut } from "./shapes";

export const health = on(
  http.get({ out: HealthOut }).public(),
  flow({ do: () => ({ ok: true as const }) }),
);
```

Call it with a typed client (contracts inferred — no separate codegen):

```typescript
import { createClient } from "okengine/client";
import type { App } from "./app";

const api = createClient<App>("http://localhost:6530");
const { data, error } = await api.main.health({});
```

Native ids: import `okid` from `okengine/okid` (the generators of `okmodel/ids`) — compact, URL-safe, cryptographically random: `.default(okid({ prefix: "usr_" }))` on a column, or `okid()()` to mint one.

Full walkthrough: [Basic usage](https://oke.omqkhafi.dev/docs/get-started/basic-usage).

## One law

Every backend behavior is a Flow: `on(Trigger) → Effects`. Endpoints, jobs, consumers, and webhooks are the same species — only the trigger changes.

```typescript
import { on, flow, signal, store, clock, gate, vault, channel, ai, plugin } from "okengine";
```

That is the core programming vocabulary. World access goes through `fx` — effects are inferred, so the Manifest can derive the typed client, Console, and MCP without a second source of truth.

| Element     | Essence                       |
| ----------- | ----------------------------- |
| **Flow**    | behavior                      |
| **Signal**  | data in motion                |
| **Store**   | data at rest                  |
| **Clock**   | time                          |
| **Gate**    | permission to act             |
| **Vault**   | protected knowledge           |
| **Channel** | reaching humans               |
| **AI**      | reaching machine intelligence |

Theory: [Introduction](https://oke.omqkhafi.dev/docs/get-started/introduction) · [Elements](https://oke.omqkhafi.dev/docs/elements) · [Why OKE](https://oke.omqkhafi.dev/docs/get-started/why).

## Next

| Want…                       | Go to                                                                  |
| --------------------------- | ---------------------------------------------------------------------- |
| Scaffold details & modes    | [Installation](https://oke.omqkhafi.dev/docs/get-started/installation) |
| Tables & queries            | [Store](https://oke.omqkhafi.dev/docs/elements/store)                  |
| Auth, rate limits, sessions | [Gate](https://oke.omqkhafi.dev/docs/elements/gate)                    |
| Queues & live events        | [Signal](https://oke.omqkhafi.dev/docs/elements/signal)                |
| Email / SMS / push          | [Channel](https://oke.omqkhafi.dev/docs/elements/channel)              |
| `oke` commands              | [CLI](https://oke.omqkhafi.dev/docs/reference/cli)                     |

Store apps sync schema with `oke db push|generate|migrate` (local `oke dev` auto-pushes). Tables are [OKModel](https://oke.omqkhafi.dev/docs/elements/store) tables in `src/db/schema.ts`.

## Documentation

| Resource     | Link                                                           |
| ------------ | -------------------------------------------------------------- |
| Docs site    | [oke.omqkhafi.dev](https://oke.omqkhafi.dev)                   |
| Get started  | [/docs/get-started](https://oke.omqkhafi.dev/docs/get-started) |
| Handbook     | [/docs](https://oke.omqkhafi.dev/docs)                         |
| Changelog    | [/changelog](https://oke.omqkhafi.dev/changelog)               |
| Agents index | [/llms.txt](https://oke.omqkhafi.dev/llms.txt)                 |
| Manifest     | [`manifest.v1.schema.json`](manifest.v1.schema.json)           |
| Budgets      | [`BUDGETS.md`](BUDGETS.md)                                     |
| Security     | [`SECURITY.md`](SECURITY.md)                                   |
| Contributing | [`CONTRIBUTING.md`](CONTRIBUTING.md)                           |

## License

Pre-1.0. Published on [npm](https://www.npmjs.com/package/okengine) and [JSR](https://jsr.io/@omqkhafi/okengine). [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0).
