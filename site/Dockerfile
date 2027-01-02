# syntax=docker/dockerfile:1
# The docs site. Build it from the repository root: docker build -f site/Dockerfile .
# Keep BUN_VERSION in sync with .bun-version.
ARG BUN_VERSION=1.5.0

FROM oven/bun:${BUN_VERSION} AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
RUN bun install --frozen-lockfile
RUN bun run --cwd site build

FROM oven/bun:${BUN_VERSION}-slim AS run
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=bun:bun /app/site/.next/standalone ./
COPY --from=build --chown=bun:bun /app/site/.next/static ./site/.next/static
COPY --from=build --chown=bun:bun /app/site/public ./site/public
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/robots.txt').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "--smol", "site/server.js"]
