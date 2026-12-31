/**
 * Query-console Gate picker — Operator, public, or a selected user / policy.
 */

import { useMemo, useState, type JSX } from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Manifest } from "../../../../../../manifest/types.ts";
import { Button } from "@/components/ui/button";
import { ELEMENT_ICONS } from "@/lib/element-icons.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils.ts";
import { useFlowsIdentities } from "@/features/units/data/use-flows-invoke.ts";
import { useGates } from "../data/use-gates.ts";
import {
  queryGateMode,
  queryGatePolicyChoices,
  queryGateToolbarLabel,
  queryGateUserChoices,
  type QueryGateMode,
  type QueryGateUserChoice,
  type RlsPickerValue,
} from "../lib/query-gate.ts";
import { storeLocale } from "../lib/store-text.ts";
import { mergeRlsGateCatalog, rlsGateCatalog } from "../lib/rls-gate-catalog.ts";
import {
  GateAsPicker,
  GateModeCard,
  GateModeDetail,
  GateModeStrip,
  GatePickerHeading,
  type GateAsTab,
} from "./query-gate-parts.tsx";

/** Props for {@link QueryGateMenu}. */
export interface QueryGateMenuProps {
  readonly manifest: Manifest | null;
  readonly value: RlsPickerValue;
  readonly onChange: (next: RlsPickerValue) => void;
}

/**
 * Toolbar control: view SQL results as Operator, public, a user, or a Gate.
 *
 * @param props - Manifest + current pick
 */
export function QueryGateMenu({ manifest, value, onChange }: QueryGateMenuProps): JSX.Element {
  const { asGate, asUserId } = value;
  const { dir, lang, text } = storeLocale();
  const gatesQuery = useGates(true);
  const [userSearch, setUserSearch] = useState("");
  const identitiesPage = useFlowsIdentities(userSearch).data;
  const catalog = useMemo(
    () => mergeRlsGateCatalog(rlsGateCatalog(manifest), gatesQuery.data ?? null),
    [manifest, gatesQuery.data],
  );
  const policies = useMemo(() => queryGatePolicyChoices(catalog), [catalog]);
  const users = useMemo(
    () => queryGateUserChoices(identitiesPage?.users ?? [], catalog, identitiesPage?.tenancy),
    [identitiesPage, catalog],
  );
  const publicDetail =
    catalog.gates.find((gate) => gate.kind === "public")?.description ??
    "Intentionally unauthenticated.";
  const mode = queryGateMode(asGate, asUserId);
  const active = asGate !== null || asUserId !== null;
  const [asTab, setAsTab] = useState<GateAsTab>(asUserId ? "user" : "policy");
  const selectedPolicy = policies.find((policy) => policy.id === asGate) ?? null;
  const selectedUser =
    users.find(
      (user) => user.userId === asUserId && (user.tenantId ?? null) === (value.asTenantId ?? null),
    ) ?? null;
  const signIn = identitiesPage?.signIn ?? false;
  const asEnabled = policies.length > 0 || signIn;

  const pickUser = (user: QueryGateUserChoice): void => {
    onChange({
      asGate: user.gate || null,
      asUserId: user.userId,
      asTenantId: user.tenantId,
      asUserLabel: user.label,
    });
  };

  const selectMode = (next: QueryGateMode): void => {
    if (next === "operator") {
      onChange({ asGate: null, asUserId: null });
      return;
    }
    if (next === "public") {
      onChange({ asGate: "public", asUserId: null });
      return;
    }
    if (mode === "as") return;
    const fallback = selectedPolicy?.id ?? policies[0]?.id ?? null;
    if (fallback === null) {
      if (users[0]) {
        setAsTab("user");
        pickUser(users[0]);
      }
      return;
    }
    setAsTab("policy");
    onChange({ asGate: fallback, asUserId: null });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(props) => (
          <Button
            {...props}
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "h-full max-w-44 min-w-0 rounded-none px-2 text-[11px]",
              active && "text-sky-800 dark:text-sky-300",
            )}
            aria-label={
              active
                ? queryGateToolbarLabel(asGate, asUserId, value.asUserLabel)
                : "View data as Operator (default)"
            }
            data-slot="store-query-gate"
          >
            <HugeiconsIcon
              icon={ELEMENT_ICONS.gate.icon}
              data-icon="inline-start"
              className="size-3.5"
            />
            <span className="truncate">
              {queryGateToolbarLabel(asGate, asUserId, value.asUserLabel ?? selectedUser?.label)}
            </span>
          </Button>
        )}
      />
      <DropdownMenuContent align="start" className="w-80 overflow-hidden p-0">
        <GatePickerHeading>View as</GatePickerHeading>
        <GateModeStrip label="View data as">
          <GateModeCard
            mode="operator"
            title="Operator"
            caption="Bypass"
            selected={mode === "operator"}
            onSelect={() => selectMode("operator")}
          />
          <GateModeCard
            mode="public"
            title="Public"
            caption="Anonymous"
            selected={mode === "public"}
            onSelect={() => selectMode("public")}
          />
          <GateModeCard
            mode="as"
            title="As"
            caption={selectedUser ? selectedUser.label : (selectedPolicy?.label ?? "User / policy")}
            selected={mode === "as"}
            disabled={!asEnabled}
            onSelect={() => selectMode("as")}
          />
        </GateModeStrip>
        {mode === "operator" ? (
          <GateModeDetail title="Operator" badge="Default">
            <span dir={dir} lang={lang}>
              {text.asOperator}
            </span>
          </GateModeDetail>
        ) : null}
        {mode === "public" ? (
          <GateModeDetail title="Public">
            {publicDetail}{" "}
            <span dir={dir} lang={lang}>
              {text.asPublic}
            </span>
          </GateModeDetail>
        ) : null}
        {mode === "as" ? (
          <GateAsPicker
            tab={asTab}
            onTabChange={setAsTab}
            policies={policies}
            users={users}
            asGate={asGate}
            asUserId={selectedUser?.id ?? null}
            signIn={signIn}
            userSearch={userSearch}
            onUserSearch={setUserSearch}
            moreUsers={identitiesPage?.next != null}
            onSelectPolicy={(policy) => {
              setAsTab("policy");
              onChange({ asGate: policy.id, asUserId: null });
            }}
            onSelectUser={(user) => {
              setAsTab("user");
              pickUser(user);
            }}
          />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
