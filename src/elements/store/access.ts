/**
 * `okengine/access` — row rules from the scopes an app already uses.
 *
 * ```ts
 * const invoices = table("invoices", { id: t.identity(), ownerId: t.text() }, {
 *   indexes: (c) => [index(c.ownerId)],
 *   policies: access(session, "invoices", {
 *     owner: "ownerId",
 *     read: "own", create: "own", update: "own", delete: "any",
 *   }),
 * });
 * ```
 *
 * It returns a plain OKModel `policies` function, one policy per command
 * (`access_read`, `access_create`, `access_update`, `access_delete`), with no
 * `to`. Nothing is added at run time: `okm generate` prints what PostgreSQL runs.
 *
 * Its own subpath: it imports `okmodel`, which the kernel and edge graphs never do.
 */
import "okmodel/policy";

import { and, includes, or, type StableExpr } from "okmodel/expr";

import { parseScope } from "../../auth/scopes.ts";
import { throwOke } from "../../kernel/errors.ts";
import { ACCESS_SCOPES, hasOkeSession, type OkModelSchemaLike } from "./okmodel-schema.ts";
import type { okeSession } from "./session.ts";

/**
 * Who a command is open to.
 *
 * - `"any"`: the caller holds `<resource>:<command>`.
 * - `"own"`: that, or it holds `<resource>:<command>:own` and the row's owner is its principal.
 * - `"open"`: no scope. The tenant policy still applies.
 */
export type AccessRule = "any" | "own" | "open";

/** The four commands. No scope implies another: `write` is none of them. */
const COMMANDS = ["read", "create", "update", "delete"] as const;
type Command = (typeof COMMANDS)[number];

/** A command left out is denied on the app login to everyone but the operator scope. */
type Rules<R extends AccessRule> = { readonly [C in Command]?: R };

/** Options of {@link access}. `"own"` needs `owner`. */
export type AccessOptions = {
  /**
   * The table has no tenant policy: `global(...)`, or a schema without
   * `rlsTenancy`. The policies are then permissive instead of restrictive.
   */
  readonly shared?: boolean;
} & (
  | ({
      /** Field that holds the owning principal's id. */
      readonly owner: string;
    } & Rules<AccessRule>)
  | ({ readonly owner?: undefined } & Rules<Exclude<AccessRule, "own">>)
);

type Session = Pick<ReturnType<typeof okeSession>, "handles" | "signed">;
type Predicate = StableExpr<boolean> | boolean;

/** Operator scope that opens a command: reads, or every write. */
const operatorScope = (command: Command) =>
  command === "read" ? "console:store.sql:read" : "console:store.sql:write";

/**
 * Row policies for one table, from the scopes of one resource.
 *
 * @param session - The signed session of `okeSession()`
 * @param resource - Scope resource: the table name in `snake_case`
 * @param options - A rule per command, `owner` for `"own"`, `shared` for a table with no tenant policy
 * @returns The table's `policies` function
 * @throws OkeError OKE1124 for an unsigned session or options that are not valid
 * @throws OkeError OKE1400 when `resource` is not a scope resource
 */
export function access(session: Session, resource: string, options: AccessOptions) {
  const refuse = (reason: string) => throwOke("STORE_ACCESS_INVALID", { resource, reason });
  if (!hasOkeSession({ session } as unknown as OkModelSchemaLike)) {
    refuse("the session is not a signed okeSession()");
  }
  const parsed = parseScope(`${resource}:read`, `access("${resource}")`);
  if (parsed.plane !== "user" || parsed.field !== undefined) {
    refuse("the resource must be a table's resource name, not a field or an operator scope");
  }

  const { owner, shared = false, ...rest } = options as AccessOptions;
  const rules = rest as Readonly<Record<string, unknown>>;
  for (const [key, rule] of Object.entries(rules)) {
    if (!(COMMANDS as readonly string[]).includes(key)) refuse(`"${key}" is not an option`);
    if (rule !== undefined && rule !== "any" && rule !== "own" && rule !== "open") {
      refuse(`${key} must be "any", "own" or "open"`);
    }
    if (rule === "own" && !owner)
      refuse(`${key}: "own" needs owner, the field with the owner's id`);
  }

  const { principal, scopes } = session.handles;
  const holds = (scope: string) => includes(scopes, scope);
  const declared: string[] = [];

  /** The predicate of one command, or `undefined` when no policy is emitted. */
  const predicate = (command: Command): Predicate | undefined => {
    const rule = rules[command] as AccessRule | undefined;
    const operator = holds(operatorScope(command));
    if (rule === undefined) return operator;
    // A tenant table is already open to its tenant, and OKModel refuses a `true` policy (OKM1550).
    if (rule === "open") return shared ? true : undefined;
    const any = `${resource}:${command}`;
    declared.push(any);
    if (rule === "any") return or([holds(any), operator]);
    declared.push(`${any}:own`);
    const own = and([holds(`${any}:own`), { [owner!]: principal }]);
    return or([holds(any), own, operator]);
  };

  const as = shared ? ("permissive" as const) : ("restrictive" as const);
  const [read, create, update, remove] = COMMANDS.map(predicate);
  const policies = () => ({
    ...(read !== undefined ? { access_read: { as, for: "select" as const, using: read } } : {}),
    ...(create !== undefined
      ? { access_create: { as, for: "insert" as const, check: create } }
      : {}),
    ...(update !== undefined
      ? { access_update: { as, for: "update" as const, using: update, check: update } }
      : {}),
    ...(remove !== undefined
      ? { access_delete: { as, for: "delete" as const, using: remove } }
      : {}),
  });
  // Boot reads these to fail on a resource the app does not have.
  return Object.assign(policies, { [ACCESS_SCOPES]: declared as readonly string[] });
}
