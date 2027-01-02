/**
 * `.dockerignore` for the app image: `COPY . .` must not take the development
 * secrets, the local state or the host's `node_modules` with it.
 */

import { join } from "node:path";

/** Patterns the build context always leaves out. The starters ship the same list. */
export const DOCKERIGNORE_PATTERNS = [
  "**/.env*",
  "!**/.env.example",
  "**/.git",
  "**/.oke",
  "**/node_modules",
  // Generated PgDog config holds the database password.
  "**/pgdog/users.toml",
  "**/pgdog/pgdog.toml",
] as const;

const HEADER = "# Added by oke docker: never in the image.";

/**
 * Create `.dockerignore` in the build context, or append what it is missing.
 * A user's own lines stay. The appended block comes last, so it wins over a
 * `!` rule above it.
 *
 * @param contextDir - Docker build context
 */
export async function ensureDockerignore(contextDir: string): Promise<void> {
  const file = Bun.file(join(contextDir, ".dockerignore"));
  const current = (await file.exists()) ? await file.text() : "";
  const lines = current.split("\n").map((line) => line.trim());
  // A later rule wins, so a `!` line only counts after the exclusion it undoes.
  const covered =
    DOCKERIGNORE_PATTERNS.every((pattern) => lines.includes(pattern)) &&
    !lines
      .slice(lines.lastIndexOf("**/.env*") + 1)
      .some((line) => line.startsWith("!") && line !== "!**/.env.example");
  if (covered) return;
  const head = current === "" || current.endsWith("\n") ? current : `${current}\n`;
  await Bun.write(file, `${head}${HEADER}\n${DOCKERIGNORE_PATTERNS.join("\n")}\n`);
}
