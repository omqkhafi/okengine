/**
 * Starter check — the path a new user takes, outside the repository.
 *
 * Packs `okengine` and `create-oke`, scaffolds each starter with the packed
 * `create-oke`, installs the packed `okengine`, then runs the project's own
 * typecheck, tests, build and `oke check`. Then `bun run dev` against a real
 * PostgreSQL: one request, `oke db push`, a table and a route added while it
 * runs, and a request to the new route.
 *
 * Needs Docker (`oke dev` starts Compose) and free `oke dev` ports. A release
 * runs it, and a pull request that changes `packages/create-oke`, `src/cli`,
 * `src/tables` or `package.json`.
 *
 * Run with `bun run check:starters` (root) or
 * `bun packages/create-oke/scripts/check-starters.ts [blank|shorter]`.
 * Any failure exits 1.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMPLATES = ["blank", "shorter"] as const;
type TemplateId = (typeof TEMPLATES)[number];

const REPO = join(import.meta.dir, "../../..");
const API = "http://127.0.0.1:6530";

/** Per-command cap. */
const STEP_TIMEOUT_MS = 10 * 60_000;
/** The first `oke dev` pulls images. */
const BOOT_TIMEOUT_MS = 5 * 60_000;
/** A save: `okm push`, then the reload. */
const RELOAD_TIMEOUT_MS = 90_000;

/** The table added while `oke dev` runs, and the route that reads it. */
const NOTES_TABLE = `import { okid } from "okmodel/ids";
import { table, t } from "okmodel/pg";
import { global } from "okmodel/tenancy";

export const notes = table(
  "notes",
  { id: t.text().primaryKey().default(okid()), body: t.text() },
  { tenancy: global("Notes") },
);
`;
const NOTES_ROUTE = `import { on, flow, http } from "okengine/http";
import { db } from "@/core";

export const list = on(
  http.get().public(),
  flow("notes.list", {
    do: async (_input, fx) =>
      (await fx.store(db).notes.page({ orderBy: { id: "asc" }, limit: 5 })).items,
  }),
);
`;

/**
 * Run one command; throw unless it exits 0.
 *
 * @param cwd - Working directory
 * @param cmd - argv
 */
async function run(cwd: string, cmd: string[]): Promise<void> {
  console.log(`\n── ${cmd.join(" ")}`);
  const proc = Bun.spawn(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  const timer = setTimeout(() => proc.kill(), STEP_TIMEOUT_MS);
  try {
    const code = await proc.exited;
    if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `bun pm pack` one package.
 *
 * @param cwd - Package folder
 * @param out - Where the tarball goes
 * @param name - Package name
 */
async function pack(cwd: string, out: string, name: string): Promise<string> {
  await run(cwd, ["bun", "pm", "pack", "--destination", out, "--quiet"]);
  const found = [...new Bun.Glob(`${name}-[0-9]*.tgz`).scanSync({ cwd: out })];
  if (found.length !== 1) throw new Error(`expected one ${name} tarball, found ${found.length}`);
  return join(out, found[0]!);
}

/**
 * Create one starter with the packed `create-oke`, on the packed `okengine`.
 *
 * @param root - Temp dir outside the repository
 * @param id - Template id
 * @param tarballs - The two packed packages
 */
async function create(
  root: string,
  id: TemplateId,
  tarballs: { okengine: string; createOke: string },
): Promise<string> {
  const tool = join(root, "tool");
  await Bun.write(join(tool, "package.json"), `{ "private": true }\n`);
  await run(tool, ["bun", "add", tarballs.createOke]);
  const name = `${id}-check`;
  await run(root, [
    "bun",
    join(tool, "node_modules/create-oke/src/index.ts"),
    name,
    "--template",
    id,
    "--yes",
    "--no-install",
  ]);
  const project = join(root, name);
  const pkgPath = join(project, "package.json");
  const pkg = (await Bun.file(pkgPath).json()) as { dependencies: Record<string, string> };
  pkg.dependencies["okengine"] = `file:${tarballs.okengine}`;
  await Bun.write(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return project;
}

/**
 * Poll one GET until it answers 200.
 *
 * @param path - Request path
 * @param timeoutMs - Max wait
 * @param running - The `oke dev` process; its exit ends the wait
 */
async function answers(path: string, timeoutMs: number, running: Bun.Subprocess): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    if (running.exitCode !== null) throw new Error(`oke dev exited ${running.exitCode}`);
    try {
      const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(5_000) });
      if (res.status === 200) {
        console.log(`\nGET ${path} → 200 ${await res.text()}`);
        return;
      }
      last = `${res.status} ${await res.text()}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await Bun.sleep(500);
  }
  throw new Error(`GET ${path} did not answer 200 in ${timeoutMs}ms: ${last}`);
}

/**
 * `bun run dev`, one request, then a new table and route under the running session.
 *
 * @param project - Installed starter
 */
async function checkDev(project: string): Promise<void> {
  console.log("\n── bun run dev");
  const dev = Bun.spawn(["bun", "run", "dev"], {
    cwd: project,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    // Its own process group: one signal reaches the CLI under `bun run`.
    detached: true,
  });
  try {
    await answers("/health", BOOT_TIMEOUT_MS, dev);
    await run(project, ["bunx", "--bun", "oke", "db", "push", "--env", "dev"]);

    const schemaPath = join(project, "src/db/schema.ts");
    const schema = await Bun.file(schemaPath).text();
    if (!schema.includes("tables: [")) throw new Error("src/db/schema.ts has no `tables: [`");
    await Bun.write(join(project, "src/db/tables/notes.ts"), NOTES_TABLE);
    await Bun.write(
      schemaPath,
      `import { notes } from "./tables/notes.ts";\n${schema.replace("tables: [", "tables: [notes, ")}`,
    );
    await Bun.write(join(project, "src/flows/notes/route.ts"), NOTES_ROUTE);
    await answers("/notes", RELOAD_TIMEOUT_MS, dev);
  } finally {
    if (dev.exitCode === null) process.kill(-dev.pid, "SIGINT");
    const force = setTimeout(() => process.kill(-dev.pid, "SIGKILL"), 60_000);
    await dev.exited;
    clearTimeout(force);
    // Volumes too: the next starter gets an empty database.
    await run(project, [
      "docker",
      "compose",
      "--env-file",
      ".env.local",
      "-f",
      "docker/docker-compose.yml",
      "down",
      "--volumes",
    ]).catch((err: unknown) => console.error(err));
  }
}

/**
 * One starter, from scaffold to a reloaded `oke dev`.
 *
 * @param id - Template id
 * @param tarballs - The two packed packages
 */
async function checkTemplate(
  id: TemplateId,
  tarballs: { okengine: string; createOke: string },
): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), `create-oke-check-${id}-`));
  try {
    const project = await create(root, id, tarballs);
    await run(project, ["bun", "install"]);
    await run(project, ["bun", "run", "typecheck"]);
    await run(project, ["bun", "run", "test"]);
    await run(project, ["bunx", "--bun", "oke", "build"]);
    await run(project, ["bunx", "--bun", "oke", "check"]);
    await checkDev(project);
    return true;
  } catch (err) {
    console.error(`check:starters: ${id} — ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const only = process.argv[2] as TemplateId | undefined;
if (only !== undefined && !(TEMPLATES as readonly string[]).includes(only)) {
  console.error(`check:starters: unknown template "${only}" (blank | shorter)`);
  process.exit(1);
}

const packed = mkdtempSync(join(tmpdir(), "create-oke-check-pack-"));
let ok = true;
try {
  const tarballs = {
    okengine: await pack(REPO, packed, "okengine"),
    createOke: await pack(join(REPO, "packages/create-oke"), packed, "create-oke"),
  };
  for (const id of only ? [only] : TEMPLATES) {
    ok = (await checkTemplate(id, tarballs)) && ok;
  }
} finally {
  rmSync(packed, { recursive: true, force: true });
}
console.log(ok ? "\ncheck:starters: ok" : "\ncheck:starters: FAILED");
process.exit(ok ? 0 : 1);
