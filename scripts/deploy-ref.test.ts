import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CONFIRM_WAITS_MS,
  confirmDeployed,
  pageShowsVersion,
  planDeploy,
  type DeployRepo,
} from "./deploy-ref.ts";

const ROOT = join(import.meta.dir, "..");
const BUILT = "a".repeat(40);
const OTHER = "b".repeat(40);

function repo(version: string, tags: Readonly<Record<string, string>> = {}): DeployRepo {
  return { tagCommit: (tag) => tags[tag], versionAt: () => version };
}

describe("a manual run", () => {
  const manual = (tag: string) => ({ name: "workflow_dispatch", tag, headSha: "" });

  test("publishes the tag's commit", () => {
    expect(planDeploy(manual(" v0.24.1 "), repo("0.24.1", { "v0.24.1": BUILT }))).toEqual({
      kind: "deploy",
      sha: BUILT,
      tag: "v0.24.1",
      version: "0.24.1",
    });
  });

  test("refuses a malformed tag without looking it up", () => {
    const unread: DeployRepo = {
      tagCommit: () => {
        throw new Error("looked up");
      },
      versionAt: () => "0.24.1",
    };
    for (const tag of [
      "",
      "main",
      "0.24.1",
      "v0.24",
      "v01.2.3",
      "--all",
      "v0.24.1;x",
      "v0.24.1\nx",
    ]) {
      expect(planDeploy(manual(tag), unread).kind, tag).toBe("refuse");
    }
  });

  test("refuses a missing tag, a mismatched one, and a prerelease", () => {
    expect(planDeploy(manual("v0.24.1"), repo("0.24.1"))).toEqual({
      kind: "refuse",
      reason: "Tag v0.24.1 does not exist.",
    });
    expect(planDeploy(manual("v0.24.1"), repo("0.24.0", { "v0.24.1": BUILT }))).toEqual({
      kind: "refuse",
      reason: `Tag v0.24.1 points at ${BUILT}, where package.json is 0.24.0.`,
    });
    const next = "0.25.0-next.1";
    expect(planDeploy(manual(`v${next}`), repo(next, { [`v${next}`]: BUILT })).kind).toBe("refuse");
  });
});

describe("a run after Release", () => {
  const release = { name: "workflow_run", tag: "", headSha: BUILT };

  test("publishes the commit Release built", () => {
    expect(planDeploy(release, repo("0.25.0", { "v0.25.0": BUILT }))).toEqual({
      kind: "deploy",
      sha: BUILT,
      tag: "v0.25.0",
      version: "0.25.0",
    });
  });

  test("skips a dry run, which has no tag", () => {
    expect(planDeploy(release, repo("0.25.0"))).toEqual({
      kind: "skip",
      reason: "Tag v0.25.0 does not exist, so nothing was released.",
    });
  });

  test("skips a prerelease, tagged or not", () => {
    const next = "0.25.0-next.1";
    for (const tags of [{}, { [`v${next}`]: BUILT }]) {
      const plan = planDeploy(release, repo(next, tags));
      expect(plan.kind).toBe("skip");
      if (plan.kind === "skip") expect(plan.reason).toContain("prerelease");
    }
  });

  test("refuses a tag on another commit, a missing commit, and a bad version", () => {
    expect(planDeploy(release, repo("0.25.0", { "v0.25.0": OTHER }))).toEqual({
      kind: "refuse",
      reason: `Tag v0.25.0 points at ${OTHER}, but the Release run built ${BUILT}.`,
    });
    expect(planDeploy({ ...release, headSha: "" }, repo("0.25.0")).kind).toBe("refuse");
    expect(planDeploy(release, repo("0.25.0\nsha=x")).kind).toBe("refuse");
  });
});

test("another event is refused", () => {
  expect(planDeploy({ name: "push", tag: "v0.24.1", headSha: BUILT }, repo("0.24.1")).kind).toBe(
    "refuse",
  );
});

test("the page has to show exactly the version", () => {
  expect(pageShowsVersion("<span>v0.24.1</span>", "0.24.1")).toBe(true);
  expect(pageShowsVersion("v0.24.10 then v0.24.1", "0.24.1")).toBe(true);
  for (const body of ["v0.24.10", "v0.24.1-next.1", "v10.24.1", "v0x24.1", ""]) {
    expect(pageShowsVersion(body, "0.24.1"), body).toBe(false);
  }
  expect(pageShowsVersion("v0.24.1", "")).toBe(false);
});

describe("the confirm step", () => {
  test("keeps fetching past an old page and a failed fetch", async () => {
    const pages = [() => "v0.24.0", () => Promise.reject(new Error("503")), () => "v0.24.1"];
    const slept: number[] = [];
    await confirmDeployed("https://docs.example", "0.24.1", {
      fetchPage: async () => pages.shift()!(),
      sleep: async (ms) => void slept.push(ms),
    });
    expect(slept).toEqual([10_000, 20_000]);
  });

  test("fails within 12 minutes of waiting, with the last reason", async () => {
    let slept = 0;
    const run = confirmDeployed("https://docs.example", "0.24.1", {
      fetchPage: async () => "v0.24.0",
      sleep: async (ms) => void (slept += ms),
    });
    await expect(run).rejects.toThrow("https://docs.example does not show 0.24.1.");
    expect(slept).toBe(CONFIRM_WAITS_MS.reduce((sum, ms) => sum + ms, 0));
    expect(slept).toBeLessThanOrEqual(12 * 60_000);
  });
});

test("the workflow follows Release, pushes an image, and moves no branch", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
  expect(JSON.parse(read("site/vercel.json"))).toEqual({
    git: { deploymentEnabled: { "**": false, release: true } },
  });
  const deploy = Bun.YAML.parse(read(".github/workflows/deploy-site.yml")) as {
    on: { workflow_run: { workflows: string[] } };
    permissions: Record<string, string>;
    concurrency: { "cancel-in-progress": boolean };
    jobs: { deploy: { permissions: Record<string, string>; steps: { run?: string }[] } };
  };
  const release = Bun.YAML.parse(read(".github/workflows/release.yml")) as { name: string };
  expect(deploy.on.workflow_run.workflows).toEqual([release.name]);
  expect(deploy.permissions).toEqual({});
  expect(deploy.jobs.deploy.permissions).toEqual({ contents: "read", packages: "write" });
  expect(deploy.concurrency["cancel-in-progress"]).toBe(false);
  for (const step of deploy.jobs.deploy.steps) {
    expect(step.run ?? "").not.toMatch(/git push|refs\/heads\/release/);
  }
  expect(/^ARG BUN_VERSION=(.+)$/m.exec(read("site/Dockerfile"))?.[1]).toBe(
    read(".bun-version").trim(),
  );
});
