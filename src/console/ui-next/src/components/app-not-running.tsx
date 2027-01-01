/**
 * What a page says when the app failed to start, instead of reading its absence as an
 * app with no sign-in.
 */
import type { JSX } from "react";

import { cn } from "@/lib/utils";

/**
 * "The app is not running", and why.
 *
 * @param props - The reason the server kept
 */
export function AppNotRunning({
  reason,
  className,
}: {
  readonly reason: string;
  readonly className?: string;
}): JSX.Element {
  return (
    <div
      role="alert"
      data-slot="app-not-running"
      className={cn("px-3 py-3 text-[12px] text-destructive", className)}
    >
      <p className="font-medium">The app is not running: it failed to start.</p>
      <p className="mt-1 max-h-32 overflow-y-auto font-mono text-[11px] break-words whitespace-pre-wrap">
        {reason}
      </p>
      <p className="mt-1 text-muted-foreground">Fix it, then restart oke dev.</p>
    </div>
  );
}
