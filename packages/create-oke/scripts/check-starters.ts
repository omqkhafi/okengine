/**
 * Starter check — scaffold each template into a temp dir, install, then run the
 * generated project's own `tsc --noEmit` and `bun run test`.
 *
 * Run with `bun run check:starters` (root) or `bun scripts/check-starters.ts [blank|shorter]`.
 * Each command is capped at 10 minutes; any failure exits 1.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scaffold } from "../src/scaffold.ts";

const TEMPLATES = ["blank", "shorter"] as const;
type TemplateId = (typeof TEMPLATES)[number];

/** Per-command cap. */
const STEP_TIMEOUT_MS = 10 * 60_000;

/**
 * Run one command in the project; resolve its exit code.
 *
 * @param cwd - Scaffolded project
 * @param cmd - argv
 */
async function run(cwd: string, cmd: string[]): Promise<number> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const timer = setTimeout(() => proc.kill(), STEP_TIMEOUT_MS);
  try {
    return await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Scaffold one template and run install · typecheck · test · build.
 *
 * @param id - Template id
 */
async function checkTemplate(id: TemplateId): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), `create-oke-check-${id}-`));
  try {
    const { targetDir } = await scaffold({
      targetDir: join(root, id),
      name: `${id}-check`,
      source: { kind: "template", id },
    });
    const steps: [string, string[]][] = [
      ["install", ["bun", "install"]],
      ["typecheck", ["bunx", "tsc", "--noEmit"]],
      ["test", ["bun", "run", "test"]],
      ["build", ["bunx", "--bun", "oke", "build"]],
    ];
    for (const [label, cmd] of steps) {
      console.log(`\n── ${id}: ${label} ──`);
      const code = await run(targetDir, cmd);
      if (code !== 0) {
        console.error(`check:starters: ${id} ${label} failed (exit ${code})`);
        return false;
      }
    }
    return true;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const only = process.argv[2] as TemplateId | undefined;
const ids = only ? [only] : [...TEMPLATES];
let ok = true;
for (const id of ids) {
  if (!(TEMPLATES as readonly string[]).includes(id)) {
    console.error(`check:starters: unknown template "${id}" (blank | shorter)`);
    process.exit(1);
  }
  ok = (await checkTemplate(id)) && ok;
}
console.log(ok ? "\ncheck:starters: ok" : "\ncheck:starters: FAILED");
process.exit(ok ? 0 : 1);
