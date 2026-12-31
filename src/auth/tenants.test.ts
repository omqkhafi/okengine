/**
 * The tenant rules, on the memory and the SQL store: who may do what, the last
 * owner, ids that are never reused, and what a removal ends.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { isApplicationScope } from "../elements/gate/permissions.ts";
import { pgliteWithEngineTables, type EngineTablesPglite } from "../tables/test-helpers.ts";
import { roles } from "./team-roles.ts";
import { createSqlTenantStore } from "./tenant-sql.ts";
import {
  addMember,
  createTenant,
  createTenantStore,
  deleteTenant,
  listTenantRoles,
  listTenantsForUser,
  removeMember,
  removeTenantRole,
  setMemberRole,
  TenantError,
  tenantRoleScopeFailure,
  upsertTenantRole,
  type TenantEnd,
  type TenantStore,
} from "./tenants.ts";

const TEAM = roles({
  owner: ["notes:read", "notes:write", "billing:refund"],
  editor: ["notes:read", "notes:write"],
  viewer: ["notes:read"],
  lead: ["notes:read", "notes:write", "tenant:members", "tenant:roles"],
});
const catalog = ["notes:read", "notes:write", "billing:refund"];

let pg: EngineTablesPglite | undefined;
afterEach(async () => {
  await pg?.close();
  pg = undefined;
});

const stores: Record<string, () => Promise<TenantStore>> = {
  memory: async () => createTenantStore(),
  sql: async () => {
    pg = await pgliteWithEngineTables({ tenants: true });
    return createSqlTenantStore(pg.conn);
  },
};

async function reason(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof TenantError) return error.reason;
    throw error;
  }
  throw new Error("expected a TenantError");
}

const as = (userId: string) => ({ userId });

describe.each(Object.keys(stores))("tenants on the %s store", (name) => {
  async function acme() {
    const store = await stores[name]!();
    store.roles = TEAM;
    await createTenant(store, { id: "acme", name: "Acme", createdBy: "ann" });
    await addMember(store, { tenantId: "acme", userId: "vic", role: "viewer" });
    await addMember(store, { tenantId: "acme", userId: "eve", role: "editor" });
    await addMember(store, { tenantId: "acme", userId: "lee", role: "lead" });
    return store;
  }
  const roleOf = async (store: TenantStore, userId: string) =>
    (await store.access("acme", userId))?.role;

  test("the creator is the owner", async () => {
    const store = await acme();
    expect(await roleOf(store, "ann")).toBe("owner");
    expect((await listTenantsForUser(store, "ann")).map((t) => [t.id, t.role])).toEqual([
      ["acme", "owner"],
    ]);
  });

  test("a member without the tenant scopes changes nothing", async () => {
    const store = await acme();
    const actor = as("vic");
    expect(
      await reason(
        upsertTenantRole(store, {
          tenantId: "acme",
          roleName: "mine",
          scopes: ["billing:refund"],
          catalog,
          actor,
        }),
      ),
    ).toBe("missing_scope");
    expect(await reason(removeMember(store, "acme", "eve", { actor }))).toBe("missing_scope");
    expect(await reason(addMember(store, { tenantId: "acme", userId: "mo", actor }))).toBe(
      "missing_scope",
    );
    expect(await reason(deleteTenant(store, "acme", { actor }))).toBe("missing_scope");
    expect(await store.ids()).toEqual(["acme"]);
    expect(await roleOf(store, "eve")).toBe("editor");
  });

  test("nobody gives or takes away scopes they do not hold, and only an owner touches an owner", async () => {
    const store = await acme();
    const actor = as("lee");
    expect(
      await reason(
        upsertTenantRole(store, {
          tenantId: "acme",
          roleName: "payer",
          scopes: ["billing:refund"],
          catalog,
          actor,
        }),
      ),
    ).toBe("exceeds_scopes");
    await upsertTenantRole(store, {
      tenantId: "acme",
      roleName: "payer",
      scopes: ["billing:refund"],
      catalog,
    });
    expect(
      await reason(
        addMember(store, {
          tenantId: "acme",
          userId: "mo",
          role: "payer",
          actor,
        }),
      ),
    ).toBe("exceeds_scopes");
    expect(
      await reason(removeTenantRole(store, { tenantId: "acme", roleName: "payer", actor })),
    ).toBe("exceeds_scopes");
    expect(await reason(removeMember(store, "acme", "ann", { actor }))).toBe("owner_only");
    expect(
      await reason(
        setMemberRole(store, {
          tenantId: "acme",
          userId: "eve",
          role: "owner",
          actor,
        }),
      ),
    ).toBe("owner_only");
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "vic",
      role: "editor",
      actor,
    });
    expect(await roleOf(store, "vic")).toBe("editor");
  });

  test("the actor's role is read in the tenant being changed", async () => {
    const store = await acme();
    await createTenant(store, { id: "other", name: "Other", createdBy: "vic" });
    expect(await reason(removeMember(store, "acme", "eve", { actor: as("vic") }))).toBe(
      "missing_scope",
    );
    expect(await reason(removeMember(store, "other", "vic", { actor: as("ann") }))).toBe(
      "not_member",
    );
    expect(await reason(deleteTenant(store, "nope", { actor: as("ann") }))).toBe("not_member");
  });

  test("an OAuth ceiling limits the tenant scopes the actor uses", async () => {
    const store = await acme();
    const actor = { userId: "ann", ceiling: new Set(["notes:read"]) };
    expect(await reason(removeMember(store, "acme", "eve", { actor }))).toBe("missing_scope");
  });

  test("a tenant always has an owner", async () => {
    const store = await acme();
    expect(await reason(removeMember(store, "acme", "ann", { actor: as("ann") }))).toBe(
      "last_owner",
    );
    expect(
      await reason(
        setMemberRole(store, {
          tenantId: "acme",
          userId: "ann",
          role: "viewer",
        }),
      ),
    ).toBe("last_owner");
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "eve",
      role: "owner",
    });
    await removeMember(store, "acme", "ann", { actor: as("ann") });
    expect(await roleOf(store, "ann")).toBeUndefined();
  });

  test("a member may always leave, but not keep their keys that way", async () => {
    const store = await acme();
    expect(
      await reason(
        removeMember(store, "acme", "vic", {
          actor: as("vic"),
          keepKeys: true,
        }),
      ),
    ).toBe("missing_scope");
    await removeMember(store, "acme", "vic", { actor: as("vic") });
    expect(await roleOf(store, "vic")).toBeUndefined();
  });

  test("addMember leaves an existing role alone; unknown roles and users are refused", async () => {
    const store = await acme();
    const again = await addMember(store, {
      tenantId: "acme",
      userId: "vic",
      role: "editor",
    });
    expect(again.role).toBe("viewer");
    expect(await reason(addMember(store, { tenantId: "acme", userId: "mo", role: "boss" }))).toBe(
      "unknown_role",
    );
    expect(await reason(addMember(store, { tenantId: "acme", userId: "" }))).toBe("unknown_user");
    store.hooks = { knownUser: async (id) => id !== "ghost" };
    expect(await reason(addMember(store, { tenantId: "acme", userId: "ghost" }))).toBe(
      "unknown_user",
    );
    expect(await reason(addMember(store, { tenantId: "none", userId: "mo" }))).toBe(
      "unknown_tenant",
    );
  });

  test("the tenant's own roles: no name from the code, not removed while held", async () => {
    const store = await acme();
    const role = { tenantId: "acme", scopes: ["notes:read"], catalog };
    expect(await reason(upsertTenantRole(store, { ...role, roleName: "editor" }))).toBe(
      "reserved_role",
    );
    expect(await reason(removeTenantRole(store, { tenantId: "acme", roleName: "viewer" }))).toBe(
      "reserved_role",
    );
    await upsertTenantRole(store, { ...role, roleName: "guest" });
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "vic",
      role: "guest",
    });
    expect(await store.access("acme", "vic")).toEqual({
      role: "guest",
      scopes: ["notes:read"],
    });
    expect(await reason(removeTenantRole(store, { tenantId: "acme", roleName: "guest" }))).toBe(
      "role_in_use",
    );
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "vic",
      role: "viewer",
    });
    await removeTenantRole(store, { tenantId: "acme", roleName: "guest" });
    expect((await listTenantRoles(store, "acme")).map((r) => [r.roleName, r.source])).toEqual([
      ["owner", "code"],
      ["editor", "code"],
      ["viewer", "code"],
      ["lead", "code"],
    ]);
  });

  test("an id is never reused; a deleted tenant's slug is free", async () => {
    const store = await stores[name]!();
    await createTenant(store, {
      id: "acme",
      name: "Acme",
      slug: "acme",
      createdBy: "ann",
    });
    expect(await reason(createTenant(store, { id: "acme", name: "B", createdBy: "mal" }))).toBe(
      "tenant_exists",
    );
    expect(
      await reason(
        createTenant(store, {
          id: "b",
          name: "B",
          slug: "acme",
          createdBy: "mal",
        }),
      ),
    ).toBe("slug_taken");
    await deleteTenant(store, "acme", { actor: as("ann") });
    expect(await store.ids()).toEqual([]);
    expect(await store.access("acme", "ann")).toBeUndefined();
    expect(await reason(createTenant(store, { id: "acme", name: "B", createdBy: "mal" }))).toBe(
      "tenant_exists",
    );
    await createTenant(store, {
      id: "new",
      name: "New",
      slug: "acme",
      createdBy: "ann",
    });
    expect(await store.ids()).toEqual(["new"]);
  });

  test("two creations of one id or slug: one wins", async () => {
    const store = await stores[name]!();
    const ids = await Promise.allSettled([
      createTenant(store, { id: "one", name: "A", createdBy: "ann" }),
      createTenant(store, { id: "one", name: "B", createdBy: "bob" }),
    ]);
    expect(ids.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const slugs = await Promise.allSettled([
      createTenant(store, { id: "s1", name: "A", slug: "s", createdBy: "ann" }),
      createTenant(store, { id: "s2", name: "B", slug: "s", createdBy: "bob" }),
    ]);
    expect(slugs.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await store.listMembers("one")).length).toBe(1);
  });

  test("two owners leaving at once: one stays", async () => {
    const store = await acme();
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "eve",
      role: "owner",
    });
    const both = await Promise.allSettled([
      removeMember(store, "acme", "ann", { actor: as("ann") }),
      removeMember(store, "acme", "eve", { actor: as("eve") }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const owners = (await store.listMembers("acme")).filter((m) => m.role === "owner");
    expect(owners).toHaveLength(1);
  });

  test("a removal and a deletion end access inside the change; a failure keeps the member", async () => {
    const store = await acme();
    const ended: TenantEnd[] = [];
    store.hooks = {
      onEnd: async (end) => {
        if (end.userId === "eve") throw new Error("revocation failed");
        ended.push(end);
        return undefined;
      },
    };
    await removeMember(store, "acme", "vic");
    await expect(removeMember(store, "acme", "eve")).rejects.toThrow();
    expect(await roleOf(store, "eve")).toBe("editor");
    await deleteTenant(store, "acme");
    expect(ended.map((e) => e.userId)).toEqual(["vic", undefined]);
  });

  test("a change drops the cached membership", async () => {
    const store = await acme();
    expect((await store.access("acme", "vic"))?.role).toBe("viewer");
    await setMemberRole(store, {
      tenantId: "acme",
      userId: "vic",
      role: "editor",
    });
    expect((await store.access("acme", "vic"))?.role).toBe("editor");
    await removeMember(store, "acme", "vic");
    expect(await store.access("acme", "vic")).toBeUndefined();
  });
});

describe("tenantRoleScopeFailure", () => {
  const names = ["booking:create", "member", "console:store.sql:write", "console:*"];

  test("unknown names and console:* fail the same way", () => {
    for (const scope of ["this:was:never:declared", "console:store.sql:write", "console:*"]) {
      expect(tenantRoleScopeFailure([scope], names)?.reason).toBe("unknown_scope");
    }
    expect(isApplicationScope("console:store.sql:write")).toBe(false);
    expect(isApplicationScope("console:*")).toBe(false);
  });

  test("application catalog names are grantable", () => {
    expect(tenantRoleScopeFailure(["booking:create", "member"], names)).toBeNull();
  });
});
