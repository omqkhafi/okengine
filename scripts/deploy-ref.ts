#!/usr/bin/env bun
/**
 * The commit the docs site may be published from, and the check that it is live.
 * `.github/workflows/deploy-vercel.yml` runs both and moves `release` between them.
 *
 * Usage:
 *   bun scripts/deploy-ref.ts                               # plan, from DEPLOY_* variables
 *   DEPLOY_VERSION=0.24.1 bun scripts/deploy-ref.ts --confirm
 */

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DOCS_ORIGIN } from "../site/lib/agent-onboard.ts";

const ROOT = join(import.meta.dir, "..");

const COMMIT = /^[0-9a-f]{40}$/;

/** `v` plus `X.Y.Z`, with an optional prerelease or build suffix. */
const TAG_NAME =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Pauses before each fetch of the production page. Their sum stays under 12 minutes. */
export const CONFIRM_WAITS_MS: readonly number[] = [
  0,
  10_000,
  20_000,
  30_000,
  40_000,
  50_000,
  ...Array<number>(9).fill(60_000),
];

/** How long one fetch may take. */
const FETCH_TIMEOUT_MS = 15_000;

/** The GitHub event the workflow runs for. */
export interface DeployEvent {
  /** `workflow_dispatch` or `workflow_run`. */
  readonly name: string;
  /** Manual `tag` input. Empty on a Release run. */
  readonly tag: string;
  /** `workflow_run.head_sha`, the commit Release built. Empty on a manual run. */
  readonly headSha: string;
}

/** What the plan reads from the repository. */
export interface DeployRepo {
  /** Commit a tag points at, or undefined when the tag does not exist. */
  readonly tagCommit: (tag: string) => string | undefined;
  /** `package.json` version at a commit. */
  readonly versionAt: (sha: string) => string;
}

/** Publish a commit, leave the site as it is, or fail the job. */
export type DeployPlan =
  | {
      readonly kind: "deploy";
      readonly sha: string;
      readonly tag: string;
      readonly version: string;
    }
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "refuse"; readonly reason: string };

/**
 * What this run publishes.
 *
 * @param event - Event name and the fields the workflow passes
 * @param repo - Tag and version lookups
 */
export function planDeploy(event: DeployEvent, repo: DeployRepo): DeployPlan {
  if (event.name === "workflow_dispatch") return planManual(event.tag.trim(), repo);
  if (event.name === "workflow_run") return planRelease(event.headSha.trim(), repo);
  return refuse(`Refusing to publish from event ${event.name || "(unset)"}.`);
}

function planManual(tag: string, repo: DeployRepo): DeployPlan {
  if (!TAG_NAME.test(tag)) {
    return refuse(`${tag || "(unset)"} is not a tag v<version>, for example v0.24.1.`);
  }
  const sha = repo.tagCommit(tag);
  if (sha === undefined) return refuse(`Tag ${tag} does not exist.`);
  const version = repo.versionAt(sha);
  if (tag !== `v${version}`) {
    return refuse(`Tag ${tag} points at ${sha}, where package.json is ${version}.`);
  }
  if (isPrerelease(version)) return refuse(prereleaseReason(version));
  return { kind: "deploy", sha, tag, version };
}

function planRelease(sha: string, repo: DeployRepo): DeployPlan {
  if (!COMMIT.test(sha)) return refuse("The Release run did not report a commit.");
  const version = repo.versionAt(sha);
  const tag = `v${version}`;
  if (!TAG_NAME.test(tag)) {
    return refuse(`package.json at ${sha} is ${version}, which is not a version.`);
  }
  const tagged = repo.tagCommit(tag);
  if (tagged !== undefined && tagged !== sha) {
    return refuse(`Tag ${tag} points at ${tagged}, but the Release run built ${sha}.`);
  }
  if (isPrerelease(version)) return { kind: "skip", reason: prereleaseReason(version) };
  if (tagged === undefined) {
    return { kind: "skip", reason: `Tag ${tag} does not exist, so nothing was released.` };
  }
  return { kind: "deploy", sha, tag, version };
}

function refuse(reason: string): DeployPlan {
  return { kind: "refuse", reason };
}

/** Whether a version has a prerelease suffix. A `+build` suffix is not one. */
function isPrerelease(version: string): boolean {
  return (version.split("+")[0] ?? version).includes("-");
}

function prereleaseReason(version: string): string {
  return `${version} is a prerelease. The site publishes only a release (X.Y.Z).`;
}

/**
 * Whether the page shows exactly this version: `0.24.1` is not in `0.24.10`,
 * `0.24.1-next.1`, or `10.24.1`.
 *
 * @param body - Response body
 * @param version - Version that was published
 */
export function pageShowsVersion(body: string, version: string): boolean {
  if (version === "") return false;
  const exact = version.replace(/[.+]/g, "\\$&");
  return new RegExp(`(?<![0-9.])${exact}(?![0-9A-Za-z.+-])`).test(body);
}

/**
 * Fetches the production page until it shows `version`, and throws the last
 * reason when the waits run out.
 *
 * @param url - Production URL
 * @param version - Version that was published
 * @param io - Fetch and sleep. Tests pass fakes
 */
export async function confirmDeployed(
  url: string,
  version: string,
  io: {
    readonly fetchPage: (url: string) => Promise<string>;
    readonly sleep: (ms: number) => Promise<void>;
  },
): Promise<void> {
  let last = "";
  for (const wait of CONFIRM_WAITS_MS) {
    if (wait > 0) await io.sleep(wait);
    try {
      if (pageShowsVersion(await io.fetchPage(url), version)) return;
      last = `${url} does not show ${version}.`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
  }
  throw new Error(`The site did not show ${version} in time. Last try: ${last}`);
}

function git(args: readonly string[]): string | undefined {
  const proc = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "inherit" });
  return proc.exitCode === 0 ? proc.stdout.toString().trim() : undefined;
}

const repository: DeployRepo = {
  tagCommit: (tag) => git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`]),
  versionAt: (sha) => {
    const source = git(["show", `${sha}:package.json`]);
    if (source === undefined) throw new Error(`package.json is missing at ${sha}.`);
    const { version } = JSON.parse(source) as { version?: unknown };
    if (typeof version !== "string") throw new Error(`package.json at ${sha} has no version.`);
    return version;
  },
};

function appendTo(name: "GITHUB_OUTPUT" | "GITHUB_STEP_SUMMARY", lines: readonly string[]): void {
  const path = process.env[name];
  if (path) appendFileSync(path, `${lines.join("\n")}\n`);
}

function resolvePlan(): void {
  const plan = planDeploy(
    {
      name: process.env["DEPLOY_EVENT"] ?? "",
      tag: process.env["DEPLOY_TAG"] ?? "",
      headSha: process.env["DEPLOY_HEAD_SHA"] ?? "",
    },
    repository,
  );
  if (plan.kind === "refuse") throw new Error(plan.reason);
  if (plan.kind === "skip") {
    appendTo("GITHUB_OUTPUT", ["deploy=false"]);
    appendTo("GITHUB_STEP_SUMMARY", ["### Site not published", "", plan.reason]);
    console.log(`Site not published. ${plan.reason}`);
    return;
  }
  appendTo("GITHUB_OUTPUT", ["deploy=true", `sha=${plan.sha}`, `version=${plan.version}`]);
  console.log(`${plan.tag} at ${plan.sha}`);
}

async function confirm(): Promise<void> {
  const version = process.env["DEPLOY_VERSION"] ?? "";
  if (version === "") throw new Error("DEPLOY_VERSION is unset.");
  await confirmDeployed(DOCS_ORIGIN, version, {
    fetchPage: async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`GET ${url} returned ${response.status}.`);
      return response.text();
    },
    sleep: (ms) => Bun.sleep(ms),
  });
  console.log(`${DOCS_ORIGIN} shows ${version}`);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { confirm: { type: "boolean", default: false } } });
  try {
    if (values.confirm) await confirm();
    else resolvePlan();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendTo("GITHUB_STEP_SUMMARY", ["### Site deploy failed", "", message]);
    console.error(message);
    process.exitCode = 1;
  }
}
