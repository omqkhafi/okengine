/**
 * Tests that read repo files as data. The import graph cannot see these reads,
 * so each one is declared here. `plan.test.ts` fails when a test reads repo
 * files and is in neither list.
 */

export interface DataInput {
  /** `Bun.Glob` patterns, repo-relative. */
  readonly when: readonly string[];
  /** Tests that run when a changed file matches. */
  readonly tests: readonly string[];
}

export const DATA_INPUTS: readonly DataInput[] = [
  {
    when: [".github/workflows/**"],
    tests: ["scripts/publish.gate.test.ts"],
  },
  {
    when: [
      ".github/workflows/deploy-site.yml",
      ".github/workflows/release.yml",
      "site/Dockerfile",
      "railpack.json",
      "site/vercel.json",
    ],
    tests: ["scripts/deploy-ref.test.ts"],
  },
  {
    when: [".github/workflows/ci.yml", ".github/rulesets/**"],
    tests: [
      "scripts/ci/plan.test.ts",
      "scripts/ci/verdict.test.ts",
      "scripts/postgres-suites.test.ts",
      "scripts/redis-suites.test.ts",
      "scripts/perf/perf.test.ts",
    ],
  },
  {
    when: [".github/workflows/perf-profile.yml", "PERF.md", "src/**/*.bench.ts"],
    tests: ["scripts/perf/perf.test.ts"],
  },
  {
    when: ["package.json", ".bun-version"],
    tests: [
      "scripts/check-deps.test.ts",
      "scripts/publish.gate.test.ts",
      "src/release/exports.test.ts",
      "src/shared/zod.test.ts",
      "src/test/export-bundle.test.ts",
      "packages/create-oke/src/local-okengine.test.ts",
      "src/docker/docker.test.ts",
      "scripts/deploy-ref.test.ts",
    ],
  },
  {
    when: ["jsr.json", "packages/*/package.json", "packages/*/jsr.json", "changelog.md"],
    tests: ["scripts/publish.gate.test.ts"],
  },
  {
    when: ["packages/create-oke/templates/**"],
    tests: [
      "packages/create-oke/src/cli.test.ts",
      "packages/create-oke/src/locales.test.ts",
      "packages/create-oke/src/transform.test.ts",
      "packages/create-oke/src/ai-setup/apply.test.ts",
      "src/runs/duckdb.test.ts",
      "src/docker/dockerignore.test.ts",
      "scripts/publish.gate.test.ts",
    ],
  },
  { when: ["AGENTS.md"], tests: ["src/cli/agents-md.test.ts"] },
  { when: ["examples/keel/**"], tests: ["src/cli/build.test.ts"] },
  { when: ["site/content/docs/**"], tests: ["src/mcp/docs-mcp.test.ts"] },
  {
    when: ["manifest.v1.schema.json"],
    tests: ["src/manifest/validate.test.ts", "src/shared/zod.test.ts"],
  },
  { when: ["tsconfig.json"], tests: ["src/cli/client-add.test.ts"] },
  {
    when: ["src/**/*.{ts,tsx}"],
    tests: ["src/shared/zod.test.ts", "src/drivers/engine-schema.test.ts"],
  },
  { when: ["src/plugins/**", "src/drivers/**"], tests: ["src/release/exports.test.ts"] },
  { when: ["src/kernel/errors*.ts"], tests: ["src/kernel/errors.registry.test.ts"] },
  { when: ["src/console/**/*.ts"], tests: ["src/console/server/dry-run.audit.test.ts"] },
  { when: ["src/console/ui-next/src/**"], tests: ["src/console/xss.gate.test.ts"] },
  {
    when: ["src/console/ui-next/index.html"],
    tests: ["src/console/ui-next/src/lib/document-meta.test.ts"],
  },
  { when: ["src/client/**", "src/client-react/**"], tests: ["src/elements/ai/events.test.ts"] },
  {
    when: ["src/console/server/serve.ts", "src/mcp/*server.ts"],
    tests: ["src/runtime/security.test.ts"],
  },
];

/** Tests that look like they read the repo and need no entry, with the reason. */
export const NOT_AN_INPUT: Readonly<Record<string, string>> = {
  "src/cli/ask-vault-gaps.test.ts": "spawns the CLI by path and reads its own temp project",
  "src/cli/dev.test.ts": "spawns the CLI by path and reads its own temp project",
  "src/drivers/clock-postgres.test.ts": "spawns a child script by path",
  "src/elements/signal.test.ts": "spawns child scripts by path",
  "src/elements/store/audit.test.ts": "writes its migrations to a temp folder and reads them there",
  "src/kernel/journal-boot.test.ts": "spawns a child script by path",
  "src/kernel/boot-bind/honor-config.test.ts": "globs its own temp folder",
};

/**
 * Text scans over the whole tracked tree. They are cheap, so the lint job runs
 * them on every change and the test jobs never do.
 */
export const ALWAYS_SCANS: readonly string[] = [
  "src/cli/doc-staleness.test.ts",
  "src/cli/competitor-mention-removal.test.ts",
  "src/drivers/vault-driver-removal.test.ts",
];

/**
 * An edit to the workflow or the test runner runs each job kind once, so a
 * broken job definition shows on the pull request that breaks it.
 */
export const WIRING = {
  when: [".github/workflows/ci.yml", "scripts/ci/run-tests.ts"],
  tests: ["tests/postgres/wiring.test.ts", "src/drivers/signal-compete.test.ts"],
} as const;

/** What `next build` reads besides what `site/` imports. */
export const SITE_INPUTS: readonly string[] = [
  "site/**",
  "docs/**",
  "AGENTS.md",
  "budgets.json",
  "changelog.md",
  "turbo.json",
  "packages/create-oke/templates/shorter/src/**",
];

/**
 * What can change the tarball, the publish dry-run or a scaffolded starter,
 * besides shipped source. Doc page text is left out: the pack check only needs
 * the folder to be there.
 */
export const PACK_INPUTS: readonly string[] = [
  "package.json",
  "jsr.json",
  "tsconfig.json",
  "turbo.json",
  "LICENSE",
  "NOTICE",
  "manifest.v1.schema.json",
  "packages/create-oke/**",
  "scripts/check-pack.ts",
  "scripts/publish.ts",
  "scripts/publish.gate.test.ts",
  "src/console/ui-next/**",
];

/** Shipped code no test imports, which the pack job runs: it builds `dist` and imports every export. */
export const PACK_PROVES: readonly string[] = ["src/release/build-lib.ts"];

/**
 * A database suite boots the engine, which loads its driver at run time and
 * reaches most of it through many steps. It follows a change at any depth: a
 * test that needs a server, imports the database test helpers, or names one of
 * these.
 */
export const DATABASE_TEST = /pglite|createTestApp/i;
export const DATABASE_HELPERS: readonly string[] = ["src/tables/test-helpers.ts"];

/** Every query goes through these, so a change to one runs every database suite. */
export const DATABASE_LAYER =
  /^src\/(?:tables|engine-state)\/|^src\/drivers\/(?:postgres[\w-]*|pg-[\w-]+|[\w-]+-postgres|pglite|signal-table-bus|signal-engine|journal-rows|clock-rows)\.ts$/;

/**
 * A pull request that changes one of these runs the starters job
 * (`check:starters`): a new app from the tarballs, and its first `oke dev`.
 */
export const STARTER_INPUTS: readonly string[] = [
  "packages/create-oke/**",
  "src/cli/**",
  "src/tables/**",
  "package.json",
];
