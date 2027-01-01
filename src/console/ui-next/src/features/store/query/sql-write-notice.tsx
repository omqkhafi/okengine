/**
 * The strip of one typed write: what a preview would change, with Apply and Discard, then
 * what the applied write changed.
 */

import type { JSX } from "react";
import { Button } from "@/components/ui/button";
import { firstClick } from "@/lib/first-click.ts";
import type { StoreLocale } from "../lib/store-text.ts";

/** A preview waiting for Apply, or the outcome of an applied write. */
export type SqlWriteState =
  | { readonly phase: "preview"; readonly affected: number }
  | { readonly phase: "done"; readonly affected: number; readonly previewed: number };

/** Props for {@link SqlWriteNotice}. */
export interface SqlWriteNoticeProps {
  readonly state: SqlWriteState;
  readonly locale: StoreLocale;
  readonly pending: boolean;
  readonly onApply: () => void;
  readonly onDiscard: () => void;
}

/**
 * What a typed write did or would do.
 *
 * @param props - State + actions
 */
export function SqlWriteNotice({
  state,
  locale,
  pending,
  onApply,
  onDiscard,
}: SqlWriteNoticeProps): JSX.Element {
  const { text } = locale;
  const preview = state.phase === "preview";
  return (
    <div
      dir={locale.dir}
      lang={locale.lang}
      role="status"
      data-slot="store-query-write"
      data-phase={state.phase}
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-900 dark:text-amber-200"
    >
      <span className="font-medium">
        {preview ? text.wouldChange(state.affected) : text.changed(state.affected)}
      </span>
      {preview ? <span>{text.notSaved}</span> : null}
      {!preview && state.affected !== state.previewed ? (
        <span data-slot="store-query-write-differs">{text.changedDiffers(state.previewed)}</span>
      ) : null}
      {state.affected === 0 ? <span>{text.noRows}</span> : null}
      {preview ? (
        <span className="ms-auto flex gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-2 text-[11px]"
            disabled={pending}
            onClick={onDiscard}
            data-slot="store-query-discard"
          >
            {text.discard}
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-6 px-2 text-[11px]"
            disabled={pending}
            onClick={firstClick(onApply)}
            data-slot="store-query-apply"
          >
            {pending ? text.applying : text.apply}
          </Button>
        </span>
      ) : null}
    </div>
  );
}
