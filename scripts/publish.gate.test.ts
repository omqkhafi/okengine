/**
 * Publish gate: workflow shape always; pack + JSR dry-run behind `PUBLISH_GATE=1`.
 *
 * Heavy preflight (`npm pack --dry-run`, `jsr publish --dry-run`) runs from
 * `bun run gate:pack` (sets `PUBLISH_GATE=1`), not ordinary `bun test`.
 *
 * Real npm/JSR publish is NOT part of this gate — that runs on version-tag
 * push (`v*`) after platform trusted-publisher / JSR linking is configured.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CI_WORKFLOW = join(ROOT, ".github/workflows/ci.yml");
const RELEASE_WORKFLOW = join(ROOT, ".github/workflows/release.yml");
const PR_META_WORKFLOW = join(ROOT, ".github/workflows/pr-meta.yml");

/** Package roots published in lockstep. */
const PACKAGES = [
  { dir: ROOT, name: "okengine" },
  { dir: join(ROOT, "packages/create-oke"), name: "create-oke" },
] as const;

const PUBLISH_GATE = process.env.PUBLISH_GATE === "1";
if (!PUBLISH_GATE) {
  console.log("skip: npm pack / jsr publish dry-run (PUBLISH_GATE≠1; run via `bun run gate:pack`)");
}

describe("publish workflow", () => {
  test("CI runs no publish job; release.yml publishes on v*", () => {
    expect(existsSync(CI_WORKFLOW)).toBe(true);
    expect(existsSync(RELEASE_WORKFLOW)).toBe(true);
    const ciYml = readFileSync(CI_WORKFLOW, "utf-8");
    const releaseYml = readFileSync(RELEASE_WORKFLOW, "utf-8");
    type PublishJob = {
      needs?: string | string[];
      environment?: string;
      permissions?: { contents?: string; "id-token"?: string };
    };
    const ci = Bun.YAML.parse(ciYml) as {
      permissions?: Record<string, string>;
      on?: { push?: unknown; pull_request?: { types?: string[] }; workflow_call?: unknown };
      jobs?: Record<string, unknown>;
    };
    const release = Bun.YAML.parse(releaseYml) as {
      on?: { push?: { tags?: string | string[] } };
      jobs?: {
        checks?: { uses?: string; permissions?: Record<string, string> };
        "publish-npm"?: PublishJob;
        "publish-jsr"?: PublishJob;
      };
    };

    // A push to main would rerun code that already passed on its pull request.
    expect(ci.on?.push).toBeUndefined();
    expect(Object.keys(ci.on ?? {}).sort()).toEqual([
      "pull_request",
      "workflow_call",
      "workflow_dispatch",
    ]);
    // Code events only: metadata edits belong to pr-meta.yml.
    expect(ci.on?.pull_request?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    expect(ci.jobs?.["pr-meta"]).toBeUndefined();
    const prMeta = Bun.YAML.parse(readFileSync(PR_META_WORKFLOW, "utf-8")) as {
      on?: { push?: unknown; pull_request?: { types?: string[] } };
      jobs?: { "pr-meta"?: unknown };
      concurrency?: { group?: string; "cancel-in-progress"?: boolean; queue?: string };
    };
    expect(prMeta.on?.push).toBeUndefined();
    expect(prMeta.on?.pull_request?.types).toEqual(
      expect.arrayContaining(["edited", "labeled", "unlabeled", "milestoned", "demilestoned"]),
    );
    expect(prMeta.jobs?.["pr-meta"]).toBeTruthy();
    // Every event's run reports: none is cancelled, running or waiting.
    expect(prMeta.concurrency?.group).toContain("github.event.pull_request.number");
    expect(prMeta.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(prMeta.concurrency?.queue).toBe("max");
    expect(ci.jobs?.["publish-npm"]).toBeUndefined();
    expect(ci.jobs?.["publish-jsr"]).toBeUndefined();

    const tags = release.on?.push?.tags;
    const tagList = Array.isArray(tags) ? tags : tags ? [tags] : [];
    expect(tagList).toContain("v*");
    expect(release.jobs?.checks?.uses).toBe("./.github/workflows/ci.yml");
    const callerPermissions = release.jobs?.checks?.permissions;
    for (const [key, value] of Object.entries(ci.permissions ?? {})) {
      expect(callerPermissions?.[key]).toBe(value);
    }

    const jobs = [
      "changes",
      "lint",
      "typecheck",
      "test",
      "postgres",
      "redis",
      "pack",
      "starters",
      "site",
      "ci",
    ];
    for (const key of jobs) expect(ci.jobs?.[key]).toBeTruthy();
    expect(ci.jobs?.["budgets"]).toBeUndefined();
    expect(release.jobs?.["publish-npm"]).toBeTruthy();
    expect(release.jobs?.["publish-jsr"]).toBeTruthy();

    for (const key of ["publish-npm", "publish-jsr"] as const) {
      const job = release.jobs?.[key];
      expect(job?.needs).toBe("checks");
      expect(job?.environment).toBe("production");
      expect(job?.permissions?.contents).toBe("read");
      expect(job?.permissions?.["id-token"]).toBe("write");
    }

    expect(ciYml).toContain("bun run lint");
    expect(ciYml).toContain("bun run fmt:check");
    expect(ciYml).toContain("bun run typecheck");
    expect(ciYml).toContain("bun scripts/ci/run-tests.ts");
    expect(ciYml).not.toContain("bun run budgets");
    expect(ciYml).toContain("bun run gate:scan");
    expect(ciYml).toContain("bun run gate:pack");
    expect(ciYml).toContain("bun run check:starters");
    expect(ciYml).toContain("bun run site:build");
    expect(ciYml).toContain("bun install --frozen-lockfile");
    expect(ciYml).not.toContain("--jsr-only");
    expect(ciYml).not.toContain("--npm-only");
    expect(releaseYml).toContain("npm install -g npm@latest");
    expect(releaseYml).toContain("--jsr-only");
    expect(releaseYml).toContain("--npm-only");
  });

  test("create-oke package.json has repository.directory for provenance", () => {
    const pkg = JSON.parse(
      readFileSync(join(ROOT, "packages/create-oke/package.json"), "utf-8"),
    ) as {
      repository?: { directory?: string; url?: string };
    };
    expect(pkg.repository?.directory).toBe("packages/create-oke");
    expect(pkg.repository?.url).toContain("okengine");
  });

  test("both packages share the same version (lockstep)", () => {
    const versions = PACKAGES.map((p) => {
      const pkg = JSON.parse(readFileSync(join(p.dir, "package.json"), "utf-8")) as {
        version: string;
      };
      const jsr = JSON.parse(readFileSync(join(p.dir, "jsr.json"), "utf-8")) as { version: string };
      return { name: p.name, pkg: pkg.version, jsr: jsr.version };
    });
    const v = versions[0]!.pkg;
    for (const row of versions) {
      expect(row.pkg).toBe(v);
      expect(row.jsr).toBe(v);
    }
  });

  test("bump-version --dry-run touches both package.json files and changelog", async () => {
    const proc = Bun.spawn(["bun", "run", "scripts/bump-version.ts", "patch", "--dry-run"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    const code = await proc.exited;
    expect(code, stderr).toBe(0);
    expect(stderr).toContain("package.json");
    expect(stderr).toContain("packages/create-oke/package.json");
    expect(stderr).toContain("changelog.md");
    // Both paths appear; versions in dry-run output share one arrow target.
    const match = stderr.match(/→\s+(\d+\.\d+\.\d+)/);
    expect(match?.[1]).toBeTruthy();
    // Starters are never part of the lockstep bump.
    expect(stderr).not.toMatch(/template\/package\.json/);
  });

  test("starters stay at seed version 0.0.1", () => {
    for (const id of ["blank", "shorter"] as const) {
      const pkgPath = join(ROOT, "packages/create-oke/templates", id, "package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
        version?: string;
      };
      expect(pkg.version).toBe("0.0.1");
    }
  });

  test("package.json has no publish lifecycle script (npm re-entry footgun)", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.publish).toBeUndefined();
    expect(pkg.scripts?.postpublish).toBeUndefined();
    expect(pkg.scripts?.release).toBe("bun run scripts/publish.ts");
  });

  test("publish.ts passes --ignore-scripts to npm publish", () => {
    const src = readFileSync(join(ROOT, "scripts/publish.ts"), "utf-8");
    expect(src).toContain("--ignore-scripts");
  });
});

describe.skipIf(!PUBLISH_GATE)("npm pack includes Console SPA", () => {
  test("okengine tarball contains src/console/ui-next/dist/index.html", async () => {
    const build = Bun.spawn(["bun", "run", "build"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const buildCode = await build.exited;
    expect(buildCode).toBe(0);

    const pack = Bun.spawn(["npm", "pack", "--dry-run"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(pack.stdout).text(),
      new Response(pack.stderr).text(),
      pack.exited,
    ]);
    expect(code).toBe(0);
    const out = `${stdout}\n${stderr}`;
    expect(out).toMatch(/src\/console\/ui-next\/dist\/index\.html/);
  }, 180_000);
});

describe.skipIf(!PUBLISH_GATE)("jsr publish --dry-run", () => {
  for (const pkg of PACKAGES) {
    test(`${pkg.name}: bunx jsr publish --dry-run`, async () => {
      // The npm `jsr` wrapper downloads a Deno zip via fetch. That transfer
      // stalls here; an installed Deno binary is the same publish CLI.
      const deno = Bun.which("deno");
      const proc = Bun.spawn(["bunx", "jsr", "publish", "--dry-run", "--allow-dirty"], {
        cwd: pkg.dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          ...(deno !== null ? { DENO_BIN_PATH: deno } : {}),
        },
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      const out = `${stdout}\n${stderr}`;
      if (code !== 0) {
        console.error(out);
      }
      expect(code).toBe(0);
      // JSR prints a success line on dry-run; accept either phrasing.
      expect(/dry run|would publish|checking|success|Simulating/i.test(out)).toBe(true);
    }, 120_000);
  }
});
