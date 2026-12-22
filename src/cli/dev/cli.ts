/**
 * Argument parsing of `oke dev`.
 *
 * @module
 */

import { runDev } from "./run.ts";

/**
 * CLI entry for `oke dev [-d [roles]]`.
 *
 * @param args - Args after `dev`
 */
export async function devCli(args: readonly string[]): Promise<number> {
  let docker: boolean | string[] | undefined;
  let noDbPush = false;
  let entry: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--docker" || a === "-d") {
      const next = args[i + 1];
      if (next && !next.startsWith("-") && /^[\w.,]+$/.test(next)) {
        docker = next
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
      } else {
        docker = true;
      }
    } else if (a === "--no-db-push") {
      noDbPush = true;
    } else if (a === "--entry" || a === "-e") entry = args[++i];
    else if (a === "--help" || a === "-h") {
      console.log(`oke dev [-d [roles]] [--no-db-push] [--entry|-e src/app.ts]

Watch · hot reload · Console :6533 · app :6530 · MCP :6535
Always starts Docker Compose under docker/ and runs the app on host Bun
with compose store drivers (Postgres/Redis). Regenerates client types on
every save. Auto-runs \`oke db push\` when schema.ts changes (opt out:
--no-db-push).

Optional \`-d\` / \`--docker\` filters which compose roles to start
(e.g. \`-d store.sql,store.kv\`). Requires a running Docker daemon.
Use \`oke test\` for PGLite / in-memory test posture (no Compose).
`);
      return 0;
    } else if (a === "--local" || a === "-l") {
      console.error("oke dev: --local was removed — `oke dev` always uses Docker Compose");
      console.error("Use `oke test` for PGLite test posture.");
      return 1;
    }
  }
  const { code } = await runDev({
    ...(docker === undefined ? {} : { docker }),
    ...(noDbPush ? { noDbPush: true } : {}),
    entry,
  });
  return code;
}
