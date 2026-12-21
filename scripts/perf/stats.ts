/** Small statistics for paired benchmark rounds. */

/**
 * Median of a non-empty list.
 *
 * @param values - Samples
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Smallest and largest sample.
 *
 * @param values - Samples
 */
export function spread(values: readonly number[]): { readonly min: number; readonly max: number } {
  if (values.length === 0) throw new Error("spread of an empty list");
  return { min: Math.min(...values), max: Math.max(...values) };
}

/**
 * Visiting order for paired rounds: base first on even rounds, PR first on odd
 * ones, so a slow or warm machine does not favor one side.
 *
 * @param rounds - Number of rounds
 */
export function interleave(rounds: number): ("base" | "pr")[] {
  const order: ("base" | "pr")[] = [];
  for (let i = 0; i < rounds; i++) {
    order.push(...(i % 2 === 0 ? (["base", "pr"] as const) : (["pr", "base"] as const)));
  }
  return order;
}
