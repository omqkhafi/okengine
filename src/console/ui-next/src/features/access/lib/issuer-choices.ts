/**
 * Who a user key can be for: each active user, once per place they can act.
 */

import type { ConsoleTenancy, FlowIdentity } from "@/client.ts";

/** One user in one place. */
export type IssuerChoice = {
  readonly key: string;
  readonly userId: string;
  readonly tenantId: string | null;
  readonly name: string;
  readonly email: string;
  /** The tenant and role; empty outside any tenant. */
  readonly where: string;
  /** Everything they hold there: the most the key can hold. */
  readonly scopes: readonly string[];
};

/**
 * Rows of the issuer list. In an app with tenants a user key names one the user is a
 * member of, so there is a row per membership and none outside.
 *
 * @param users - One page of the app's users
 * @param tenancy - Whether the app has tenants
 */
export function issuerChoices(
  users: readonly FlowIdentity[],
  tenancy: ConsoleTenancy,
): readonly IssuerChoice[] {
  return users
    .filter((user) => user.status === "active")
    .flatMap((user): IssuerChoice[] => {
      const base = { userId: user.id, name: user.name || user.email, email: user.email };
      if (tenancy === "off") {
        return [{ ...base, key: user.id, tenantId: null, where: "", scopes: user.scopes }];
      }
      return user.tenants.map((tenant) => ({
        ...base,
        key: `${user.id}@${tenant.id}`,
        tenantId: tenant.id,
        where: `${tenant.name} · ${tenant.role}`,
        scopes: tenant.scopes,
      }));
    });
}
