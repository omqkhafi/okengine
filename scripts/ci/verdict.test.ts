import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PLANNED, problems, type Need } from "./verdict.ts";

const ROOT = join(import.meta.dir, "../..");

const OUT = {
  typecheck: "false",
  test: "[]",
  postgres: "[]",
  redis: "false",
  site: "false",
  pack: "false",
  starters: "false",
};
const ok: Need = { result: "success" };
const skip: Need = { result: "skipped" };
const needs = (over: Record<string, Need> = {}, out: Record<string, string> = {}) => ({
  changes: { result: "success", outputs: { ...OUT, ...out } },
  lint: ok,
  typecheck: skip,
  test: skip,
  postgres: skip,
  redis: skip,
  site: skip,
  pack: skip,
  starters: skip,
  ...over,
});

describe("ci verdict", () => {
  test("passes when each job succeeded or was left out by the plan", () => {
    expect(problems(needs())).toEqual([]);
    const all = { typecheck: "true", test: "[{}]", postgres: "[{}]" };
    expect(problems(needs({ typecheck: ok, test: ok, postgres: ok }, all))).toEqual([]);
  });

  test("fails on a failed or cancelled job", () => {
    expect(problems(needs({ lint: { result: "failure" } }))).toEqual(["lint: failure"]);
    expect(problems(needs({ site: { result: "cancelled" } }))).toEqual(["site: cancelled"]);
  });

  test("fails on a job skipped although the plan asked for it", () => {
    expect(problems(needs({}, { redis: "true" }))).toEqual([
      "redis: skipped although the plan asked for it",
    ]);
    expect(problems(needs({ lint: skip }))).toEqual([
      "lint: skipped although the plan asked for it",
    ]);
  });

  test("fails when there is no plan", () => {
    const found = problems({ ...needs(), changes: { result: "failure" } });
    expect(found).toContain("changes: failure");
    expect(found).toContain("test: skipped without a plan");
  });

  test("fails on a job it was not told about", () => {
    expect(problems({ ...needs(), extra: ok })).toEqual([
      "extra: the verdict does not know this job",
    ]);
    const { pack: _pack, ...rest } = needs();
    expect(problems(rest)).toEqual(["pack: missing from the needs of the ci job"]);
  });
});

describe("the one required check", () => {
  const ci = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { needs?: string | string[]; if?: string }>;
  };

  test("needs every job but perf-report and always runs", () => {
    const others = Object.keys(ci.jobs).filter((job) => job !== "ci" && job !== "perf-report");
    expect([ci.jobs.ci!.needs].flat().sort()).toEqual(others.sort());
    expect(Object.keys(PLANNED).sort()).toEqual(others.sort());
    expect(ci.jobs.ci!.if).toBe("${{ always() }}");
  });

  test("is what the ruleset requires, with pr-meta", () => {
    const ruleset = JSON.parse(readFileSync(join(ROOT, ".github/rulesets/main.json"), "utf8")) as {
      rules: { type: string; parameters?: { required_status_checks?: { context: string }[] } }[];
    };
    const rule = ruleset.rules.find((entry) => entry.type === "required_status_checks");
    expect(rule!.parameters!.required_status_checks!.map((check) => check.context)).toEqual([
      "ci",
      "pr-meta",
    ]);
  });
});
