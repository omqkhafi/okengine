# okengine docs site

Next.js + [Fumadocs](https://fumadocs.dev) documentation site (black/glass theme,
better-auth-style how-tos).

- Handbook content lives directly under `content/docs/`.
- **Changelog** (`/changelog`) is derived from the root `changelog.md` — keep that
  file in lockstep with the published `okengine` version.

## Commands

```bash
bun run dev           # Next development server
bun run build         # static export → out/
bun run start         # serve out/
```

From the monorepo root:

```bash
bun run site:dev
bun run site:build
```

## Deployment

`next.config.mjs` sets `output: 'export'` for production builds only (so
`next dev` can 404 unknown docs paths instead of throwing). The build
produces a static `out/` directory — host it anywhere (no cloud lock-in).

## Publishing

<https://oke.omqkhafi.dev> is built by Vercel from the branch `release`, with
`site/` as the project's Root Directory. [`vercel.json`](vercel.json) turns off
every other branch, so a merge to `main` publishes nothing and a pull request
gets no preview.

`release` is moved only by the `Deploy site` workflow
(`.github/workflows/deploy-vercel.yml`):

- **On a release.** When the `Release` workflow succeeds, `release` moves to the
  commit it built. The tag `v<package.json version>` must point at that commit.
  A prerelease, or a run with no tag, leaves the site as it is, and the job
  summary says why.
- **By hand.** Actions → Deploy site → Run workflow, with the tag, or:

  ```bash
  gh workflow run deploy-vercel.yml --ref main -f tag=v0.24.1
  ```

  The tag must exist and match the `package.json` version at its commit. A
  prerelease is refused.

The job then fetches the live page until it shows the version, for up to 12
minutes, and fails if it does not.

**Going back to an older version** is the same manual run with the older tag.
Running a tag that `release` already points at pushes nothing, so Vercel starts
no build; redeploy or promote that deployment in Vercel instead. Re-running the
`Release` workflow of an older tag also moves the site back to that tag.
