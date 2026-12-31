/**
 * The entries of the audit log. A row opens to its before and after.
 */

import { useState, type JSX } from "react";
import type { AuditEntry } from "@/client.ts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { auditColumns, auditValueText } from "./audit-change.ts";
import type { AuditLocale } from "./audit-text.ts";

const OP_INK: Record<AuditEntry["op"], string> = {
  insert: "text-emerald-700 dark:text-emerald-400",
  update: "text-amber-700 dark:text-amber-400",
  delete: "text-red-700 dark:text-red-400",
};

/**
 * Newest first, one button per change, plus the next keyset page.
 *
 * @param props - Entries, words, and paging
 */
export function AuditEntries({
  entries,
  locale,
  compact = false,
  hasMore,
  loadingMore,
  onMore,
}: {
  readonly entries: readonly AuditEntry[];
  readonly locale: AuditLocale;
  /** One row's history: the table and key are already known. */
  readonly compact?: boolean;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly onMore: () => void;
}): JSX.Element {
  const [open, setOpen] = useState<string | null>(null);
  const { text } = locale;

  if (entries.length === 0) {
    return <p className="px-4 py-6 text-sm text-muted-foreground">{text.empty}</p>;
  }

  return (
    <div data-slot="audit-entries">
      <ul className="divide-y divide-border/50 border-b border-border/50">
        {entries.map((entry) => {
          const expanded = open === entry.id;
          return (
            <li key={entry.id}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setOpen(expanded ? null : entry.id)}
                className={cn(
                  "grid w-full items-baseline gap-x-3 gap-y-0.5 px-4 py-2 text-start text-xs hover:bg-muted/50",
                  compact
                    ? "grid-cols-[1fr_auto]"
                    : "grid-cols-[1fr_auto] md:grid-cols-[12rem_6rem_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]",
                  expanded && "bg-muted/50",
                )}
                data-slot="audit-entry"
              >
                <time dateTime={entry.at} className="text-muted-foreground">
                  {new Date(entry.at).toLocaleString(locale.lang)}
                </time>
                <span className={cn("font-semibold", OP_INK[entry.op])}>{text[entry.op]}</span>
                {compact ? null : (
                  <span className="min-w-0 truncate font-mono" dir="ltr">
                    <bdi>{entry.table}</bdi> <span className="text-muted-foreground">#</span>
                    <bdi>{entry.rowKey}</bdi>
                  </span>
                )}
                <span className={cn("min-w-0 truncate", compact && "col-span-2")}>
                  <bdi className="font-mono">{entry.principal || entry.login}</bdi>
                  {entry.actor ? (
                    <>
                      {` · ${text.actingAs} `}
                      <bdi className="font-mono">{entry.actor}</bdi>
                    </>
                  ) : null}
                  {entry.principal === "" ? (
                    <span className="text-muted-foreground">{` · ${text.noContext}`}</span>
                  ) : null}
                </span>
                {compact ? null : (
                  <span className="min-w-0 truncate font-mono text-muted-foreground">
                    <bdi>{entry.tenant ?? ""}</bdi>
                  </span>
                )}
              </button>
              {expanded ? <AuditChangeView entry={entry} locale={locale} /> : null}
            </li>
          );
        })}
      </ul>
      {hasMore ? (
        <div className="flex justify-center py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={onMore}
            data-slot="audit-more"
          >
            {loadingMore ? text.loading : text.more}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function AuditChangeView({
  entry,
  locale,
}: {
  readonly entry: AuditEntry;
  readonly locale: AuditLocale;
}): JSX.Element {
  const { text } = locale;
  const facts = [
    [text.surface, entry.surface],
    [text.request, entry.request],
    [text.login, entry.login],
  ] as const;
  return (
    <div className="border-t border-border/50 bg-muted/20 px-4 py-3" data-slot="audit-change">
      <dl className="mb-3 flex flex-wrap gap-x-5 gap-y-1 text-[11px]">
        {facts.map(([label, value]) =>
          value ? (
            <div key={label} className="flex min-w-0 gap-1.5">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 font-mono break-words">
                <bdi>{value}</bdi>
              </dd>
            </div>
          ) : null,
        )}
      </dl>
      <table className="w-full table-fixed border-collapse text-[11px]">
        <thead>
          <tr className="text-muted-foreground">
            <th scope="col" className="w-1/4 pb-1 text-start font-medium">
              {text.column}
            </th>
            <th scope="col" className="pb-1 text-start font-medium">
              {text.before}
            </th>
            <th scope="col" className="pb-1 text-start font-medium">
              {text.after}
            </th>
          </tr>
        </thead>
        <tbody>
          {auditColumns(entry).map(({ column, before, after }) => (
            <tr key={column} className="border-t border-border/40 align-top">
              <th scope="row" className="py-1 pe-2 text-start font-mono font-normal break-words">
                <bdi>{column}</bdi>
              </th>
              <td className="py-1 pe-2 font-mono break-words text-muted-foreground">
                <bdi>{auditValueText(before, text.redacted)}</bdi>
              </td>
              <td className="py-1 font-mono break-words">
                <bdi>{auditValueText(after, text.redacted)}</bdi>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
