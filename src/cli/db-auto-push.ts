/**
 * Debounced schema auto-push for `oke dev`.
 */

/** Default debounce for schema-change → push. */
export const DB_AUTO_PUSH_DEBOUNCE_MS = 300;

/**
 * Resolve whether auto-push is enabled for this `oke dev` session.
 *
 * @param options - Explicit CLI opt-out / config (`docker` ignored — kept for call-site compat)
 */
export function resolveDevAutoPush(options: {
  readonly noDbPush?: boolean;
  /** @deprecated Ignored — `oke dev` is always Docker Compose. */
  readonly docker?: boolean;
  readonly configAutoPush?: boolean;
}): boolean {
  void options.docker;
  if (options.noDbPush) return false;
  return options.configAutoPush !== false;
}

/**
 * Create a debounced callback runner.
 *
 * @param fn - Async work
 * @param ms - Debounce window
 */
export function createDebouncedRunner(
  fn: () => void | Promise<void>,
  ms = DB_AUTO_PUSH_DEBOUNCE_MS,
): {
  readonly trigger: () => void;
  readonly cancel: () => void;
} {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    trigger() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void fn();
      }, ms);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
