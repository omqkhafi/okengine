#!/usr/bin/env bun
/**
 * The one required check. It passes when every job succeeded or was skipped
 * because the plan left it out. Failed, cancelled, or skipped for any other
 * reason fails it.
 *
 * Usage: `NEEDS='${{ toJSON(needs) }}' bun scripts/ci/verdict.ts`
 */

export interface Need {
  readonly result: string;
  readonly outputs?: Readonly<Record<string, string>>;
}

/** Job → whether the plan asked for it, from the outputs of `changes`. */
export const PLANNED: Readonly<Record<string, (out: Readonly<Record<string, string>>) => boolean>> =
  {
    changes: () => true,
    lint: () => true,
    typecheck: (out) => out.typecheck === "true",
    test: (out) => out.test !== "[]",
    postgres: (out) => out.postgres !== "[]",
    redis: (out) => out.redis === "true",
    site: (out) => out.site === "true",
    pack: (out) => out.pack === "true",
    starters: (out) => out.starters === "true",
  };

/**
 * Why the run fails, one line per job. Empty means it passes.
 *
 * @param needs - The `needs` context of the `ci` job
 */
export function problems(needs: Readonly<Record<string, Need>>): string[] {
  const out = needs.changes?.outputs ?? {};
  const found: string[] = [];
  for (const job of Object.keys(PLANNED)) {
    if (!(job in needs)) found.push(`${job}: missing from the needs of the ci job`);
  }
  for (const [job, { result }] of Object.entries(needs)) {
    const planned = PLANNED[job];
    if (!planned) found.push(`${job}: the verdict does not know this job`);
    else if (result === "success") continue;
    else if (result !== "skipped") found.push(`${job}: ${result}`);
    else if (needs.changes?.result !== "success") found.push(`${job}: skipped without a plan`);
    else if (planned(out)) found.push(`${job}: skipped although the plan asked for it`);
  }
  return found;
}

if (import.meta.main) {
  const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, Need>;
  const found = problems(needs);
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
  if (found.length > 0) {
    console.error(`\nci failed:\n${found.map((line) => `  - ${line}`).join("\n")}`);
    process.exit(1);
  }
  console.log("\nci passed");
}
