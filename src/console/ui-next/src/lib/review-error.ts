/**
 * What the approvals and decision review queues say when an answer is not taken.
 */

const WORDS: Readonly<Record<string, string>> = {
  Conflict: "Someone else resolved this first. The list is up to date now.",
  JournalLeaseBusy: "The run is busy. Try again in a moment.",
};

/**
 * @param error - Failure of a Console call
 * @returns A sentence, or the code when there is nothing else to say
 */
export function reviewErrorText(error: {
  readonly code: string;
  readonly message?: string;
}): string {
  return WORDS[error.code] ?? error.message ?? error.code;
}
