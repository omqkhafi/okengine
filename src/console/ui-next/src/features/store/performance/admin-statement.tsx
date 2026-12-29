/**
 * A statement only a database administrator may run, to copy.
 */

import type { JSX } from "react";
import { CopyInlineButton } from "@/components/explorer/copy-inline-button.tsx";
import { storeLocale } from "../lib/store-text.ts";

/** Props for {@link AdminStatement}. */
export interface AdminStatementProps {
  /** What is missing, and who adds it. */
  readonly label: string;
  readonly sql: string;
}

/**
 * Label, statement and copy button. The Console never runs it.
 *
 * @param props - Label and statement
 */
export function AdminStatement({ label, sql }: AdminStatementProps): JSX.Element {
  const { dir, lang, text } = storeLocale();
  return (
    <span
      className="flex flex-wrap items-center gap-x-2 gap-y-1"
      dir={dir}
      lang={lang}
      data-slot="admin-statement"
    >
      <span>{label}</span>
      <span className="inline-flex items-center gap-1" dir="ltr">
        <code className="font-mono text-foreground">{sql}</code>
        <CopyInlineButton value={sql} label={text.copyStatement} />
      </span>
    </span>
  );
}
