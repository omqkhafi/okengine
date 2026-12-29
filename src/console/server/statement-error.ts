/**
 * The message a failed statement should show: the server's, when there is one.
 * OKModel's own text for `select 1/0` is only "Invalid value". Its own module, so a
 * flow does not load the data browser to word an error.
 *
 * @param error - What the statement threw
 */
export function statementError(error: unknown): string {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause instanceof Error && cause.message !== "") return cause.message;
  return error instanceof Error ? error.message : String(error);
}
