/**
 * `roles()` — role names and their scopes, written in code.
 *
 * Plain data: nothing is copied to the database, so a deploy that changes a
 * role applies at once. No imports, so `gate.auth` can read it everywhere.
 */

/** The role every set of tenant roles has. */
export const OWNER_ROLE = "owner";

/**
 * Engine scopes, valid only inside a tenant: change members, change roles,
 * delete the tenant. `owner` always has them; another role names them.
 */
export const TENANT_SCOPES = ["tenant:members", "tenant:roles", "tenant:delete"] as const;

/** Roles declared in code. */
export interface TeamRoles<Name extends string = string> {
  /** Declared role names, in order. */
  readonly names: readonly Name[];
  /**
   * Whether `name` is declared here.
   *
   * @param name - Role name
   */
  has(name: string): boolean;
  /**
   * The scopes written for `name`; none for an unknown role.
   *
   * @param name - Role name
   */
  scopesOf(name: string): string[];
}

/**
 * Declare roles.
 *
 * ```ts
 * export const teamRoles = roles({
 *   owner: ["notes:read", "notes:write", "billing:refund"],
 *   viewer: ["notes:read"],
 * });
 * // gate: { auth: { tenant: { roles: teamRoles } } }
 * // or, without tenants: scopes: async ({ userId }) => teamRoles.scopesOf(await roleOf(userId))
 * ```
 *
 * @param map - Role name → scopes
 */
export function roles<const Map_ extends Readonly<Record<string, readonly string[]>>>(
  map: Map_,
): TeamRoles<Extract<keyof Map_, string>> {
  const byName = new Map<string, readonly string[]>(
    Object.entries(map).map(([name, scopes]) => [name, Object.freeze([...scopes])]),
  );
  return Object.freeze({
    names: Object.freeze([...byName.keys()]) as readonly Extract<keyof Map_, string>[],
    has: (name: string) => byName.has(name),
    scopesOf: (name: string) => [...(byName.get(name) ?? [])],
  });
}

/** The roles of an app that declares none: no application scopes. */
export const DEFAULT_TENANT_ROLES: TeamRoles = roles({ owner: [], member: [] });
