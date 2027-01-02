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

`next.config.ts` sets `output: "standalone"`: the build is a Next.js server,
not a static export, because `proxy.ts` picks Markdown at request time.
[`Dockerfile`](Dockerfile) packs that server into an image. Build it from the
repository root:

```bash
docker build -f site/Dockerfile -t oke-site .
docker run --rm -p 3000:3000 oke-site
```

## Publishing

<https://oke.omqkhafi.dev> runs on our own server with Dokploy. GitHub Actions
builds the image and pushes it to `ghcr.io/omqkhafi/okengine-site` as
`<version>` and `latest`. The server only pulls `latest` and runs it. A merge to
`main` publishes nothing and a pull request gets no preview.
[`vercel.json`](vercel.json) keeps Vercel from building `main`.

[`railpack.json`](../railpack.json) is a trial beside this: Dokploy builds it on
the server with Railpack, with Build Path `/`. It does not change what a release
publishes: the GHCR image.

Only the `Deploy site` workflow (`.github/workflows/deploy-site.yml`) publishes:

- **On a release.** When the `Release` workflow succeeds, the image is built from
  the commit it built. The tag `v<package.json version>` must point at that
  commit. A prerelease, or a run with no tag, leaves the site as it is, and the
  job summary says why.
- **By hand.** Actions → Deploy site → Run workflow, with the tag, or:

  ```bash
  gh workflow run deploy-site.yml --ref main -f tag=v0.24.1
  ```

  The tag must exist and match the `package.json` version at its commit. A
  prerelease is refused.

The job asks Dokploy to deploy, then fetches the live page until it shows the
version, for up to 12 minutes, and fails if it does not. It reads the
repository variables `DOKPLOY_URL` and `DOKPLOY_APP_ID` and the secret
`DOKPLOY_API_KEY`. While `DOKPLOY_APP_ID` is unset, the image is pushed and
nothing is deployed.

**Going back to an older version** is the same manual run with the older tag.
It moves `latest` to that tag's image. Re-running the `Release` workflow of an
older tag does the same.
