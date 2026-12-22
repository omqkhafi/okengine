# OKE dependency pins and traps

Read from [SKILL.md](SKILL.md) when a bump looks suspicious. Update this file when a new trap is discovered.

## Intentional pins

| Package               | Where                   | Pin / form                            | Why                                                                       |
| --------------------- | ----------------------- | ------------------------------------- | ------------------------------------------------------------------------- |
| `okengine`            | template                | `file:../..`                          | Local workspace link for scaffold tests                                   |
| `@types/bun`          | root, create-oke        | `"latest"`                            | Track Bun types with the toolchain                                        |
| `@fumadocs/base-ui`   | site                    | `^` aligned with core                 | Real package name (not `fumadocs-ui` npm alias)                           |
| `fumadocs-core`       | site                    | exact or `^` aligned with ui          | Pair with `@fumadocs/base-ui` version                                     |
| peer optional drivers | root `peerDependencies` | ranges like `>=0.5.0`                 | Widen only when supported floor changes                                   |
| `oxc-parser`          | root `dependencies`     | `^` aligned with `@oxc-project/types` | Hard dep — `oke dev` / boot Manifest extract needs it (not optional peer) |

## Reject defaults for bulk `ncu`

```bash
--reject okengine
```

Add more to `--reject` for any package the user said to leave alone.

## Post-install checks

| After bumping                     | Check                                                                   |
| --------------------------------- | ----------------------------------------------------------------------- |
| fumadocs-*                        | `site/package.json` has `@fumadocs/base-ui`; core and ui versions match |
| oxc-parser / `@oxc-project/types` | versions match each other                                               |
| playwright / `@playwright/test`   | versions match each other                                               |
| next + fumadocs                   | site `types:check` or a quick `next build` if majors moved              |

## Version channel rule

```
if current matches /\d+\.\d+\.\d+-(rc|beta|alpha|canary)/
  → update only within that prerelease channel
  → never replace with registry "latest" when latest is a lower major/minor stable
```
