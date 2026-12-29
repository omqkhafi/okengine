/**
 * Audit page — the rows `audit()` of `okengine/audit` recorded. Read only.
 */

import { TransactionHistoryIcon } from "@hugeicons/core-free-icons";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { JSX, ReactNode } from "react";
import { EXPLORER_PAGE_CLASS } from "@/components/explorer/explorer-chrome.ts";
import { SectionEmpty } from "@/components/shell/section-empty.tsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AuditEntries } from "./audit-entries.tsx";
import { isoFromLocal, validateAuditSearch, type AuditSearch } from "./audit-search.ts";
import { auditLocale } from "./audit-text.ts";
import { useAuditList } from "./use-audit.ts";

const SELECT_CLASS =
  "h-8 w-full min-w-0 border border-input bg-background px-2 text-xs text-foreground outline-none focus-visible:border-ring";

/**
 * Filters in the URL, keyset pages under them.
 */
export function AuditPage(): JSX.Element {
  const search = validateAuditSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const navigate = useNavigate();
  const locale = auditLocale(search.lang);
  const { text } = locale;
  const from = isoFromLocal(search.from);
  const to = isoFromLocal(search.to);
  const list = useAuditList({
    ...(search.table ? { table: search.table } : {}),
    ...(search.row ? { rowKey: search.row } : {}),
    ...(search.person ? { person: search.person } : {}),
    ...(search.tenant ? { tenant: search.tenant } : {}),
    ...(search.op ? { op: search.op } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  });

  const set = (key: keyof AuditSearch, value: string): void => {
    void navigate({
      to: "/audit",
      search: validateAuditSearch({ ...search, [key]: value }) as never,
      replace: true,
    });
  };

  const first = list.data?.pages[0];
  const entries = list.data?.pages.flatMap((page) => page.entries) ?? [];
  const filtered = Object.keys(search).some((key) => key !== "lang");
  const input = (key: "row" | "person" | "tenant" | "from" | "to", type = "text") => (
    <Input
      type={type}
      value={search[key] ?? ""}
      onChange={(event) => set(key, event.target.value)}
      className="h-8 min-w-0 text-xs"
      data-slot={`audit-filter-${key}`}
    />
  );

  return (
    <div className={EXPLORER_PAGE_CLASS} dir={locale.dir} lang={locale.lang} data-slot="audit-page">
      <header className="shrink-0 border-b border-border/60 px-4 py-2.5">
        <h1 className="text-sm font-semibold">{text.title}</h1>
        <p className="text-xs text-muted-foreground">{text.subtitle}</p>
      </header>
      {first && !first.enabled ? (
        <div className="p-4">
          <SectionEmpty
            title={text.offTitle}
            description={text.offText}
            icon={TransactionHistoryIcon}
          />
        </div>
      ) : (
        <>
          <form
            className="grid shrink-0 grid-cols-2 items-end gap-2 border-b border-border/60 px-4 py-2.5 md:grid-cols-4 xl:grid-cols-[repeat(7,minmax(0,1fr))_auto]"
            onSubmit={(event) => event.preventDefault()}
          >
            <Field label={text.table}>
              <select
                className={SELECT_CLASS}
                value={search.table ?? ""}
                onChange={(event) => set("table", event.target.value)}
                data-slot="audit-filter-table"
              >
                <option value="">{text.allTables}</option>
                {first?.tables.map((table) => (
                  <option key={table} value={table}>
                    {table}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={text.row}>{input("row")}</Field>
            <Field label={text.person}>{input("person")}</Field>
            <Field label={text.tenant}>{input("tenant")}</Field>
            <Field label={text.op}>
              <select
                className={SELECT_CLASS}
                value={search.op ?? ""}
                onChange={(event) => set("op", event.target.value)}
                data-slot="audit-filter-op"
              >
                <option value="">{text.allOps}</option>
                <option value="insert">{text.insert}</option>
                <option value="update">{text.update}</option>
                <option value="delete">{text.delete}</option>
              </select>
            </Field>
            <Field label={text.from}>{input("from", "datetime-local")}</Field>
            <Field label={text.to}>{input("to", "datetime-local")}</Field>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!filtered}
              onClick={() =>
                void navigate({
                  to: "/audit",
                  search: (search.lang ? { lang: search.lang } : {}) as never,
                  replace: true,
                })
              }
            >
              {text.clear}
            </Button>
          </form>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {list.isError ? (
              <p role="alert" className="px-4 py-6 text-sm text-destructive">
                {list.error.message}
              </p>
            ) : list.isPending ? (
              <p className="px-4 py-6 text-sm text-muted-foreground">{text.loading}</p>
            ) : (
              <AuditEntries
                entries={entries}
                locale={locale}
                hasMore={list.hasNextPage}
                loadingMore={list.isFetchingNextPage}
                onMore={() => void list.fetchNextPage()}
              />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function Field({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[10px] font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
