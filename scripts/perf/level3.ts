#!/usr/bin/env bun
/**
 * perf-report Level 3 — manual only (the `perf-profile` workflow, `workflow_dispatch`).
 * CPU profile (`--cpu-prof-md`) of one bench, or the noise of the okid suite.
 *
 * Usage: bun scripts/perf/level3.ts <noise|okid|cold-start|routing|aot|run-query> [rounds]
 */

import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { formatNoise } from "./noise.ts";
import { parseMitata } from "./level2.ts";
import { writeSummary } from "./summary.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** Profile targets: a mitata script, or a `bun test` bench file. */
const TARGETS = {
  okid: { file: "src/kernel/ids.bench.ts", runner: "script" },
  "cold-start": { file: "src/runtime/cold-start.bench.ts", runner: "test" },
  routing: { file: "src/kernel/routing-budget.bench.ts", runner: "test" },
  aot: { file: "src/compiler/aot.bench.ts", runner: "test" },
  "run-query": { file: "src/runs/query.bench.ts", runner: "test" },
} as const;

const target = process.argv[2] ?? "";
const rounds = Math.max(2, Number(process.argv[3] ?? 10));

if (target === "noise") {
  const runs = new Map<string, number[]>();
  for (let i = 0; i < rounds; i++) {
    const result = Bun.spawnSync(["bun", TARGETS.okid.file, "--json"], { cwd: ROOT });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    for (const bench of parseMitata(result.stdout.toString())) {
      runs.set(bench.alias, [...(runs.get(bench.alias) ?? []), bench.avg]);
    }
  }
  writeSummary(["## perf-profile · noise", "", formatNoise(TARGETS.okid.file, runs)].join("\n"));
} else if (target in TARGETS) {
  const { file, runner } = TARGETS[target as keyof typeof TARGETS];
  const out = mkdtempSync(join(tmpdir(), "oke-prof-"));
  const argv =
    runner === "script"
      ? ["bun", "--cpu-prof-md", `--cpu-prof-dir=${out}`, file]
      : ["bun", "--cpu-prof-md", `--cpu-prof-dir=${out}`, "test", `./${file}`];
  const result = Bun.spawnSync(argv, { cwd: ROOT });
  const profile = readdirSync(out).find((name) => name.endsWith(".md"));
  const text = profile ? readFileSync(join(out, profile), "utf8") : "(no profile written)";
  writeSummary(
    [
      `## perf-profile · ${target}`,
      "",
      `\`${argv.slice(1).join(" ")}\` exited ${result.exitCode}. Top of the CPU profile (full text is in the step log):`,
      "",
      text.split("\n").slice(0, 40).join("\n"),
    ].join("\n"),
  );
  process.stdout.write(`\n::group::full CPU profile\n${text}\n::endgroup::\n`);
} else {
  process.stderr.write(
    `unknown target "${target}". Use noise or ${Object.keys(TARGETS).join(", ")}.\n`,
  );
  process.exit(2);
}
