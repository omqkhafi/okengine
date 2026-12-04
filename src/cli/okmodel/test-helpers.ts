/**
 * Test helper for the OKModel CLI suites: a real OKModel app in a temp directory.
 * The app resolves `okmodel` through a link to this repo's `node_modules`, like
 * an app that installed it.
 */
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repoNodeModules = new URL("../../../node_modules", import.meta.url).pathname;

/** A schema module: one table, optionally more columns. */
export function notesSchema(extra = "", tables = ""): string {
  return `import { schema, table, t } from "okmodel/pg";
const notes = table("notes", { id: t.identity(), title: t.text()${extra} });
${tables}
export const appSchema = schema({ tables: [notes${tables === "" ? "" : ", tags"}] });
`;
}

/** The second table of {@link notesSchema}. */
export const TAGS_TABLE = `const tags = table("tags", { id: t.identity(), label: t.text() });`;

/** An OKModel app on disk. */
export interface OkModelFixture {
  readonly root: string;
  /** Write `db/schema.ts`. */
  schema(source: string): Promise<void>;
  /** Write `.env.local` (the `dev` overlay) with one `DATABASE_URL`. */
  envLocal(url: string): Promise<void>;
  cleanup(): Promise<void>;
}

/** Options for {@link okModelApp}. */
export interface OkModelAppOptions {
  /** The env var `okmodel.config.ts` reads the URL from (default `DATABASE_URL`). */
  readonly urlVar?: string;
  /** Extra source for `okmodel.config.ts`'s object (e.g. `targets`). */
  readonly config?: string;
  /** Where the schema module lives, relative to the app root (default `db/schema.ts`). */
  readonly schemaFile?: string;
}

/**
 * Create an OKModel app: `okmodel.config.ts` reading its URL from the env,
 * `db/schema.ts`, `src/app.ts`.
 *
 * @param options - Env var and config
 */
export async function okModelApp(options: OkModelAppOptions = {}): Promise<OkModelFixture> {
  const root = await mkdtemp(join(tmpdir(), "oke-okmodel-"));
  const schemaFile = options.schemaFile ?? "db/schema.ts";
  await mkdir(dirname(join(root, schemaFile)), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await symlink(repoNodeModules, join(root, "node_modules"));
  const urlVar = options.urlVar ?? "DATABASE_URL";
  await Bun.write(
    join(root, "okmodel.config.ts"),
    `import { defineConfig } from "okmodel/migrate";
export default defineConfig({
  schema: "./${schemaFile}",
  ${options.config ?? `database: process.env.${urlVar}!,`}
});
`,
  );
  await Bun.write(join(root, schemaFile), notesSchema());
  await Bun.write(join(root, "src/app.ts"), "export {};\n");
  return {
    root,
    schema: async (source) => {
      await Bun.write(join(root, schemaFile), source);
    },
    envLocal: async (url) => {
      await Bun.write(join(root, ".env.local"), `DATABASE_URL=${url}\n`);
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

/**
 * What no output may carry: the URL, and its credentials as they sit in a URL
 * (`user:password@`; a bare password can be an ordinary word such as `postgres`).
 *
 * @param url - A database URL
 */
export function secretsIn(url: string): string[] {
  const parsed = new URL(url);
  return [url, `${parsed.username}:${parsed.password}@`];
}

/**
 * Assert-friendly: the secrets text carries, or `[]`.
 *
 * @param text - Output
 * @param url - A database URL
 */
export function leaks(text: string, url: string): string[] {
  const found = secretsIn(url).filter((secret) => text.includes(secret));
  if (/postgres(?:ql)?:\/\//i.test(text)) found.push("a postgres:// URL");
  return found;
}
