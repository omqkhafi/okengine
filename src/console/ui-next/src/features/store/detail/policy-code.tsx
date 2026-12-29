/**
 * A policy's definition as OKModel code to paste in the schema, or why there is none.
 */

import type { JSX } from "react";
import { CopyInlineButton } from "@/components/explorer/copy-inline-button.tsx";
import { storeLocale } from "../lib/store-text.ts";

/** Props for {@link PolicyCode}. */
export interface PolicyCodeProps {
  /** Source to paste. Empty when the policy cannot be declared. */
  readonly code: string;
  /** Why there is no source, a `NoPolicyCode` of the server. */
  readonly noCode: string | null;
}

/**
 * Code block of the policy detail.
 *
 * @param props - The row's `code` and `no_code`
 */
export function PolicyCode({ code, noCode }: PolicyCodeProps): JSX.Element {
  const { dir, lang, text } = storeLocale();
  if (code === "") {
    return (
      <div
        className="border-t border-border/50 py-3"
        dir={dir}
        lang={lang}
        data-slot="policy-no-code"
      >
        <p className="text-xs font-medium">{text.noCode}</p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {(noCode !== null ? text.noCodeReason[noCode] : undefined) ?? noCode}
        </p>
      </div>
    );
  }
  return (
    <div className="border-t border-border/50 py-3" dir={dir} lang={lang} data-slot="policy-code">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium">{text.code}</p>
        <CopyInlineButton value={code} label={text.copyCode} />
      </div>
      <pre
        dir="ltr"
        className="mt-2 overflow-x-auto rounded-md border border-border/60 bg-muted/30 p-2 font-mono text-[11px] leading-relaxed"
      >
        {code}
      </pre>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{text.codeHelp}</p>
    </div>
  );
}
