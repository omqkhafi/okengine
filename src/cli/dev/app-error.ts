/**
 * The words the Console shows for an app that failed to start: the error's message,
 * with no secret and no URL password in it.
 */
import { readComposeEnv } from "../compose-env.ts";
import { scrub, secretsOf } from "../okmodel/okm.ts";

/** Env names whose value does not go on a page. */
const SECRET_NAME = /SECRET|PASSWORD|TOKEN|KEY|URL|DSN|CREDENTIAL/i;

/** Characters of the message the Console keeps. */
const LIMIT = 600;

/**
 * Describe a boot failure for the Console.
 *
 * @param cwd - Project root, for `.env.local`
 * @param error - What the boot threw
 */
export async function describeBootError(cwd: string, error: unknown): Promise<string> {
  const values = [...Object.entries(process.env), ...(await readComposeEnv(cwd))]
    .filter(([name]) => SECRET_NAME.test(name))
    .map(([, value]) => value);
  const message = error instanceof Error ? error.message : String(error);
  return (
    scrub(message, secretsOf(values))
      // `scheme://user:password@host`, whatever the scheme.
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s"'`<>/]*@/gi, "$1<redacted>@")
      .replace(
        /\b(password|passwd|pwd|secret|token)(["']?\s*[=:]\s*["']?)[^\s"'&,;}]+/gi,
        "$1$2<redacted>",
      )
      .slice(0, LIMIT)
  );
}
