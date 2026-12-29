/**
 * History tab of a data browser row: the audit list for its table, key and tenant.
 */

import type { JSX } from "react";
import { AuditEntries } from "./audit-entries.tsx";
import { auditLocale } from "./audit-text.ts";
import { useAuditRow } from "./use-audit.ts";

/**
 * @param props - Store ref, SQL table, the row's cells, and the selected tenant
 */
export function RowHistory(props: {
  readonly storeRef: string;
  readonly table: string;
  readonly row: Readonly<Record<string, unknown>>;
  readonly tenant?: string | null | undefined;
}): JSX.Element {
  const locale = auditLocale();
  const { text } = locale;
  const list = useAuditRow({
    ref: props.storeRef,
    table: props.table,
    row: props.row,
    ...(props.tenant ? { tenant: props.tenant } : {}),
  });
  const first = list.data?.pages[0];

  return (
    <div className="-mx-4" dir={locale.dir} lang={locale.lang} data-slot="row-history">
      {list.isError ? (
        <p role="alert" className="px-4 py-6 text-sm text-destructive">
          {list.error.message}
        </p>
      ) : !first ? (
        <p className="px-4 py-6 text-sm text-muted-foreground">{text.loading}</p>
      ) : !first.enabled ? (
        <div className="px-4 py-6 text-sm">
          <p className="font-medium">{text.rowOffTitle}</p>
          <p className="text-muted-foreground">{text.rowOffText}</p>
        </div>
      ) : (
        <AuditEntries
          compact
          entries={list.data!.pages.flatMap((page) => page.entries)}
          locale={locale}
          hasMore={list.hasNextPage}
          loadingMore={list.isFetchingNextPage}
          onMore={() => void list.fetchNextPage()}
        />
      )}
    </div>
  );
}
