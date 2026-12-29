/**
 * Store resource workbench — compact identity chrome + browse/edit surface.
 * Schema lives in column headers; writers/readers surface in the command strip.
 */

import { useEffect, useMemo, useState, type JSX, type ReactNode } from "react";
import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Folder01Icon,
  SecurityCheckIcon,
  ShieldEnergyIcon,
  ShieldOff,
  Timer01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { Manifest } from "../../../../../../manifest/types.ts";
import { piiLogicalCount } from "../../../../../../elements/store/classify.ts";
import type { RunRow, StoreListChild, StoreListStore } from "@/client.ts";
import { CopyInlineButton } from "@/components/explorer/copy-inline-button.tsx";
import { DetailHeader } from "@/components/explorer/detail-header.tsx";
import { EXPLORER_STRIP_TOKEN_CLASS } from "@/components/explorer/explorer-chrome.ts";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { durationTone, durationToneClass } from "@/features/flows/traces/duration-tone.ts";
import { formatDuration } from "@/features/flows/traces/format-duration.ts";
import { cn } from "@/lib/utils";
import { filesDriverLabel, filesDriverOrigin } from "../lib/files-origin.ts";
import { latestReplicaLagFromRuns } from "../lib/replica-lag.ts";
import {
  isSqlCatalogChild,
  storeChildLabel,
  storeChildRlsPolicyCount,
  storeChildShowsRls,
} from "../lib/sql-catalog.ts";
import { resourceHeaderChildRef, STORE_FACET_SPECS } from "../lib/store-tree.ts";
import { storeLocale } from "../lib/store-text.ts";
import { BrowseSection } from "./browse-section.tsx";

/** Props for {@link ResourcePanel}. */
export interface ResourcePanelProps {
  readonly store: StoreListStore;
  readonly child: StoreListChild;
  readonly manifest: Manifest | null;
  readonly tenancyDeclared: boolean;
  readonly tenants: readonly string[];
  readonly tenant: string | null;
  readonly onTenantChange: (tenant: string | null) => void;
  /** Live-merged runs buffer — replica lag follows the newest touching run. */
  readonly runs?: readonly RunRow[];
  /** Start-panel collapse control. */
  readonly leading?: ReactNode;
}

/**
 * Right-pane workbench for a selected store child (effectRef identity).
 *
 * @param props - Selection + Manifest + tenancy + live runs
 */
export function ResourcePanel({
  store,
  child,
  manifest,
  tenancyDeclared,
  tenants,
  tenant,
  onTenantChange,
  runs = [],
  leading,
}: ResourcePanelProps): JSX.Element {
  const drift = store.migrationDrift;
  const spec = STORE_FACET_SPECS[store.facet];
  const catalog = isSqlCatalogChild(child);
  const piiCount = catalog ? 0 : piiLogicalCount(child.piiColumns);
  const [piiMasked, setPiiMasked] = useState(true);

  useEffect(() => {
    setPiiMasked(true);
  }, [child.effectRef]);

  const effectRefs = useMemo(
    () => new Set(store.children.map((c) => c.effectRef)),
    [store.children],
  );
  const lagMs = latestReplicaLagFromRuns(runs, effectRefs) ?? store.replicaLagMs;
  const lagTone = lagMs != null ? durationTone(lagMs) : null;

  const files = store.facet === "files";
  const showsRls = storeChildShowsRls(child);
  const rlsOn = child.rls === true;
  const rlsCount = storeChildRlsPolicyCount(child, manifest, store.name);
  const showStatus = Boolean(
    drift || lagMs !== null || store.contentAddressed || piiCount > 0 || showsRls,
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden" data-slot="resource-panel">
      <DetailHeader
        dataSlot="resource-header"
        leading={leading}
        icon={<HugeiconsIcon icon={files ? Folder01Icon : spec.icon} className="size-4" />}
        wellClassName={spec.wellClass}
        title={storeChildLabel(child)}
        badge={
          <>
            <span
              className="shrink-0 font-mono text-[10px] font-medium tracking-[0.08em] text-muted-foreground uppercase"
              data-slot="facet-badge"
            >
              {files ? "Bucket" : spec.label}
            </span>
            {store.description ? (
              <span className="min-w-0 truncate text-[11px] text-muted-foreground">
                {store.description}
              </span>
            ) : null}
          </>
        }
        subtitle={
          <>
            {files ? (
              <>
                <span className="shrink-0 font-mono text-[11px] leading-none text-muted-foreground">
                  {filesDriverLabel(store.driverId)}
                </span>
                <span aria-hidden className="text-border">
                  ·
                </span>
                <span className="shrink-0 text-[11px] leading-none text-muted-foreground">
                  {filesDriverOrigin(store.driverId)}
                </span>
                <span aria-hidden className="text-border">
                  ·
                </span>
                <code className="min-w-0 truncate font-mono text-[11px] leading-none text-foreground/70">
                  {child.effectRef}
                </code>
                <CopyInlineButton value={child.effectRef} label="Copy effect ref" />
              </>
            ) : (
              <ResourceRefSubtitle storeRef={store.ref} effectRef={child.effectRef} />
            )}
          </>
        }
        actions={
          showStatus ? (
            <div className="flex h-full shrink-0 items-stretch" data-slot="resource-status">
              {lagMs !== null && lagTone ? (
                <StatusChip
                  chipClassName={durationToneClass(lagTone)}
                  icon={<HugeiconsIcon icon={Timer01Icon} className="size-3" aria-hidden />}
                  title="Replica lag from the newest run that touched this store"
                  data-slot="replica-lag"
                >
                  <span className="font-mono tabular-nums">{formatDuration(lagMs)}</span>
                  <span className="opacity-70">lag</span>
                </StatusChip>
              ) : null}
              {store.contentAddressed ? <StatusChip>content-addressed</StatusChip> : null}
              {showsRls ? (
                <StatusChip
                  tone={rlsOn ? "emerald" : "neutral"}
                  icon={
                    <HugeiconsIcon
                      icon={rlsOn ? ShieldEnergyIcon : ShieldOff}
                      className="size-3"
                      aria-hidden
                    />
                  }
                  title={
                    rlsOn
                      ? rlsCount > 0
                        ? `Row-level security enabled · ${rlsCount} ${rlsCount === 1 ? "policy" : "policies"}`
                        : "Row-level security enabled"
                      : "Row-level security disabled"
                  }
                  role="status"
                  data-slot="resource-rls"
                  data-rls={rlsOn ? "on" : "off"}
                >
                  {rlsOn && rlsCount > 0 ? `${rlsCount} RLS` : "RLS"}
                </StatusChip>
              ) : null}
              {piiCount > 0 ? (
                <StatusChip
                  tone={piiMasked ? "sky" : "amber"}
                  icon={<HugeiconsIcon icon={SecurityCheckIcon} className="size-3" aria-hidden />}
                  title={
                    piiMasked
                      ? `PII masked on ${child.piiColumns.join(", ")}. Click to show all cleartext (audited).`
                      : `PII visible on ${child.piiColumns.join(", ")}. Click to remask.`
                  }
                  pressed={piiMasked}
                  ariaLabel={
                    piiMasked
                      ? `PII masking on for ${piiCount} columns. Show all.`
                      : `PII visible for ${piiCount} columns. Hide all.`
                  }
                  data-slot="pii-toggle"
                  onClick={() => setPiiMasked((on) => !on)}
                >
                  {piiCount} PII
                </StatusChip>
              ) : null}
              {drift ? (
                <StatusChip
                  tone={drift.drifted ? "amber" : "emerald"}
                  icon={
                    <HugeiconsIcon
                      icon={drift.drifted ? Alert02Icon : CheckmarkCircle02Icon}
                      className="size-3"
                      aria-hidden
                    />
                  }
                  title={`Migration — declared ${drift.declared} / applied ${drift.applied ?? "(none)"}`}
                  role="status"
                  data-slot="migration-drift"
                  data-drifted={drift.drifted ? "true" : "false"}
                >
                  {drift.drifted ? "Drifted" : "In sync"}
                  <span className="font-mono opacity-70">{shortFp(drift.declared)}</span>
                </StatusChip>
              ) : null}
            </div>
          ) : undefined
        }
      />

      {store.catalogError !== undefined ? (
        <p
          className="shrink-0 border-b border-destructive/25 bg-destructive/5 px-3 py-1.5 text-xs text-destructive"
          role="alert"
          data-slot="catalog-error"
        >
          {storeLocale().text.catalogError}: <bdi>{store.catalogError}</bdi>
        </p>
      ) : null}

      {store.warnings.length > 0 ? (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-500/25 bg-amber-500/5 px-3 py-1.5">
          <HugeiconsIcon
            icon={Alert02Icon}
            className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden
          />
          <ul
            className="flex flex-col gap-0.5 text-[11px] leading-relaxed text-amber-800 dark:text-amber-300"
            aria-label="Warnings"
          >
            {store.warnings.map((w) => (
              <li key={`${w.key}:${w.code}`}>
                <span className="font-mono">{w.key}</span>: {w.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <BrowseSection
        store={store}
        child={child}
        manifest={manifest}
        tenancyDeclared={tenancyDeclared}
        tenants={tenants}
        tenant={tenant}
        onTenantChange={onTenantChange}
        piiMasked={piiMasked}
      />
    </div>
  );
}

function ResourceRefSubtitle({
  storeRef,
  effectRef,
}: {
  readonly storeRef: string;
  readonly effectRef: string;
}): JSX.Element {
  const childRef = resourceHeaderChildRef(storeRef, effectRef);
  return (
    <>
      <span className="shrink-0 font-mono text-[11px] leading-none text-muted-foreground">
        {storeRef}
      </span>
      {childRef ? (
        <>
          <span aria-hidden className="text-border">
            ·
          </span>
          <code className="min-w-0 truncate font-mono text-[11px] leading-none text-foreground/70">
            {childRef}
          </code>
        </>
      ) : null}
      <CopyInlineButton value={effectRef} label="Copy effect ref" />
    </>
  );
}

type ChipTone = "neutral" | "emerald" | "amber" | "sky";

const CHIP_TONES: Record<ChipTone, string> = {
  neutral: "text-muted-foreground",
  emerald: "text-emerald-700 dark:text-emerald-400",
  amber: "text-amber-800 dark:text-amber-300",
  sky: "text-sky-700 dark:text-sky-400",
};

/** Props for {@link StatusChip}. */
interface StatusChipProps {
  readonly tone?: ChipTone;
  readonly icon?: ReactNode;
  readonly title?: string;
  readonly children: ReactNode;
  readonly role?: string;
  readonly "data-slot"?: string;
  readonly "data-drifted"?: string;
  readonly "data-rls"?: string;
  readonly pressed?: boolean;
  readonly onClick?: () => void;
  readonly ariaLabel?: string;
  readonly chipClassName?: string;
}

/**
 * Status token in the identity strip. Pass `onClick` to make it a toggle.
 *
 * @param props - Tone + optional leading icon
 */
function StatusChip({
  tone = "neutral",
  icon,
  title,
  children,
  role,
  "data-slot": dataSlot,
  "data-drifted": dataDrifted,
  "data-rls": dataRls,
  pressed,
  onClick,
  ariaLabel,
  chipClassName,
}: StatusChipProps): JSX.Element {
  const className = cn(
    EXPLORER_STRIP_TOKEN_CLASS,
    "whitespace-nowrap",
    chipClassName ?? CHIP_TONES[tone],
    onClick && "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
  );

  const chip = onClick ? (
    <button
      type="button"
      className={className}
      aria-pressed={pressed}
      aria-label={ariaLabel}
      data-slot={dataSlot}
      data-drifted={dataDrifted}
      data-rls={dataRls}
      onClick={onClick}
    >
      {icon}
      {children}
    </button>
  ) : (
    <span
      className={className}
      role={role}
      data-slot={dataSlot}
      data-drifted={dataDrifted}
      data-rls={dataRls}
    >
      {icon}
      {children}
    </span>
  );

  if (!title) return chip;

  return (
    <Tooltip>
      <TooltipTrigger
        render={(props) => (
          <span {...props} className="flex self-stretch">
            {chip}
          </span>
        )}
      />
      <TooltipContent side="bottom" className="max-w-xs text-[11px]">
        {title}
      </TooltipContent>
    </Tooltip>
  );
}

function shortFp(fp: string): string {
  return fp.length > 12 ? `${fp.slice(0, 12)}…` : fp;
}
