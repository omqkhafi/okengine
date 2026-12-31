/**
 * How the Console's two logins connect to an OKModel store. Loaded on the first
 * Console read of a postgres store, never by a flow.
 *
 * - **viewer** (`VIEWER_DATABASE_URL`): `readOnly`, as the role it logs in as.
 * - **editor** (`CONSOLE_DATABASE_URL`): sets the store login's role (`oke_app`) in
 *   every transaction, so an edit holds exactly the app's rights and policies. It is
 *   opened with `writeSql: true` for the one write an operator types; the viewer never is.
 */
import { sessionSettings } from "okmodel/session";

import { probeLoginRole } from "../../drivers/pg-roles.ts";
import type { ConsoleLoginOptions } from "./okmodel.ts";
import type { OkModelSchemaLike } from "./okmodel-schema.ts";
import type { ConsoleClientMode } from "./runtime.ts";
import { sessionAsRole } from "./session.ts";

/**
 * @param schema - The store's OKModel schema
 * @param roleUrl - The URL whose login names the role: the viewer's own, or the app's
 * @param mode - Which Console login
 */
export async function consoleLogin(
  schema: OkModelSchemaLike,
  roleUrl: string,
  mode: ConsoleClientMode,
): Promise<ConsoleLoginOptions> {
  const role = (await probeLoginRole(roleUrl)).name;
  if (mode === "editor") return { session: sessionAsRole(schema.session, role), writeSql: true };
  return { session: schema.session ?? sessionSettings({}), readOnly: { role } };
}
