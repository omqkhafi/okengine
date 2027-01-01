/**
 * The app's users and roles, as the right pane shows them when no key is selected.
 */

import { useQuery } from "@tanstack/react-query";
import { useState, type JSX, type ReactNode } from "react";
import { accessRoleMembers, type AccessRoleRow, type ConsoleTenancy } from "@/client.ts";
import {
  EXPLORER_COUNT_CLASS,
  EXPLORER_ROW_CLASS,
  EXPLORER_STRIP_CLASS,
  SECTION_HEAD_CLASS,
} from "@/components/explorer/explorer-chrome.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils.ts";
import { useFlowsIdentitiesPage } from "@/features/units/data/use-flows-invoke.ts";
import { AppNotRunning } from "@/components/app-not-running.tsx";
import { ACCESS_TEXT as text } from "../lib/access-text.ts";

/** Props for {@link AccessDirectory}. */
export interface AccessDirectoryProps {
  readonly signIn: boolean;
  /** Why the app is not running, when it failed to start. */
  readonly appError?: string | undefined;
  readonly tenancy: ConsoleTenancy;
  readonly roles: readonly AccessRoleRow[];
  readonly leading?: ReactNode;
}

/**
 * Users, one page at a time, and the roles written in code.
 *
 * @param props - What the app has
 */
export function AccessDirectory({
  signIn,
  appError,
  tenancy,
  roles,
  leading,
}: AccessDirectoryProps): JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto" data-slot="access-directory">
      {leading ? <div className={EXPLORER_STRIP_CLASS}>{leading}</div> : null}
      <div>
        {appError !== undefined ? (
          <AppNotRunning reason={appError} />
        ) : signIn ? (
          <>
            <Users tenancy={tenancy} />
            <Roles tenancy={tenancy} roles={roles} />
          </>
        ) : (
          <p className="px-3 py-3 text-[12px] text-muted-foreground" data-slot="access-no-sign-in">
            {text.noSignIn}
          </p>
        )}
      </div>
    </div>
  );
}

function Users({ tenancy }: { readonly tenancy: ConsoleTenancy }): JSX.Element {
  const [search, setSearch] = useState("");
  const [after, setAfter] = useState<string | null>(null);
  const page = useFlowsIdentitiesPage(search, after).data;
  const users = page?.users ?? [];
  return (
    <section className="border-b border-border/60" aria-label={text.users}>
      <Head title={text.users} />
      <Input
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setAfter(null);
        }}
        placeholder={text.searchUsers}
        aria-label={text.searchUsers}
        flat
        className="h-8 px-3 text-[12px]"
      />
      {users.length === 0 ? (
        <p className="px-3 py-2 text-[11px] text-muted-foreground">{text.noUsers}</p>
      ) : (
        <ul data-slot="access-users">
          {users.map((user) => (
            <li key={user.id} className={cn(EXPLORER_ROW_CLASS, "h-auto gap-2 px-3 py-1")}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px]">{user.name || user.email}</span>
                <span className="block truncate font-mono text-[10px] text-muted-foreground">
                  <bdi>{user.email}</bdi> · <bdi>{user.id}</bdi>
                </span>
              </span>
              {user.status === "active" ? null : (
                <span className="text-[10px] text-destructive">{text.disabled}</span>
              )}
              <span className="min-w-0 truncate text-end font-mono text-[10px] text-muted-foreground">
                {tenancy === "off" ? (
                  <bdi>{user.scopes.join(" ") || text.noScopes}</bdi>
                ) : (
                  user.tenants.map((tenant) => (
                    <span key={tenant.id} className="block">
                      <bdi>
                        {tenant.name} · {tenant.role}
                      </bdi>
                    </span>
                  ))
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Pager after={after} next={page?.next ?? null} onPage={setAfter} />
    </section>
  );
}

function Roles({
  tenancy,
  roles,
}: {
  readonly tenancy: ConsoleTenancy;
  readonly roles: readonly AccessRoleRow[];
}): JSX.Element {
  return (
    <section className="border-b border-border/60" aria-label={text.roles}>
      <Head title={text.roles} meta={String(roles.length)} />
      <p className="px-3 py-1 text-[11px] text-muted-foreground">
        {roles.length === 0 ? text.noRoles : text.rolesReadOnly}
      </p>
      {roles.length === 0 ? null : (
        <ul data-slot="access-roles">
          {roles.map((role) => (
            <li key={role.id} className={cn(EXPLORER_ROW_CLASS, "h-auto gap-2 px-3 py-1")}>
              <span className="w-24 shrink-0 truncate font-mono text-[11px]">{role.name}</span>
              <bdi className="min-w-0 flex-1 font-mono text-[10px] text-muted-foreground">
                {role.scopes.join(" ") || text.noScopes}
              </bdi>
            </li>
          ))}
        </ul>
      )}
      {tenancy === "off" || roles.length === 0 ? null : <Members />}
    </section>
  );
}

/** How many members hold each role, one page of tenants at a time. */
function Members(): JSX.Element {
  const [search, setSearch] = useState("");
  const [after, setAfter] = useState<string | null>(null);
  const page = useQuery({
    queryKey: ["console.access.roleMembers", search.trim(), after],
    queryFn: async () => {
      const res = await accessRoleMembers({
        ...(search.trim() ? { search: search.trim() } : {}),
        ...(after ? { after } : {}),
      });
      if (res.error || !res.data) throw new Error(res.error?.message ?? "Empty role members");
      return res.data;
    },
  }).data;
  const tenants = page?.tenants ?? [];
  return (
    <div className="border-t border-border/60" data-slot="access-role-members">
      <Head title={text.members} />
      <Input
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setAfter(null);
        }}
        placeholder={text.searchTenants}
        aria-label={text.searchTenants}
        flat
        className="h-8 px-3 text-[12px]"
      />
      {tenants.length === 0 ? (
        <p className="px-3 py-2 text-[11px] text-muted-foreground">{text.noTenants}</p>
      ) : (
        <ul>
          {tenants.map((tenant) => (
            <li key={tenant.id} className={cn(EXPLORER_ROW_CLASS, "gap-2 px-3")}>
              <span className="min-w-0 flex-1 truncate text-[12px]">
                <bdi>{tenant.name}</bdi>
              </span>
              {tenant.roles.map((role) => (
                <span key={role.role} className="font-mono text-[10px] text-muted-foreground">
                  <bdi>
                    {role.role} {role.members}
                  </bdi>
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
      <Pager after={after} next={page?.next ?? null} onPage={setAfter} />
    </div>
  );
}

function Head({ title, meta }: { readonly title: string; readonly meta?: string }): JSX.Element {
  return (
    <header className={cn(EXPLORER_STRIP_CLASS, "items-center gap-2 px-3")}>
      <h3 className={cn(SECTION_HEAD_CLASS, "leading-none")}>{title}</h3>
      {meta ? <span className={cn(EXPLORER_COUNT_CLASS, "ms-auto")}>{meta}</span> : null}
    </header>
  );
}

function Pager({
  after,
  next,
  onPage,
}: {
  readonly after: string | null;
  readonly next: string | null;
  readonly onPage: (after: string | null) => void;
}): JSX.Element | null {
  if (after === null && next === null) return null;
  return (
    <div className="flex gap-1 px-2 py-1">
      {after === null ? null : (
        <Button type="button" variant="ghost" size="sm" onClick={() => onPage(null)}>
          {text.firstPage}
        </Button>
      )}
      {next === null ? null : (
        <Button type="button" variant="ghost" size="sm" onClick={() => onPage(next)}>
          {text.nextPage}
        </Button>
      )}
    </div>
  );
}
