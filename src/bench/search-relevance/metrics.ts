/**
 * Ranking metrics for graded answers: 2 = answers the query, 1 = related, absent = 0.
 */

/** Grades of one query, keyed by document id. */
export type Grades = ReadonlyMap<string, number>;

/** Cut-off every metric uses. */
export const K = 10;

/** Discounted cumulative gain of grades in rank order: `(2^g - 1) / log2(rank + 1)`. */
function dcg(grades: readonly number[]): number {
  return grades.reduce((sum, g, i) => sum + (2 ** g - 1) / Math.log2(i + 2), 0);
}

/** nDCG@k: DCG of the ranking over the DCG of the best possible ranking. */
export function ndcg(
  ranked: readonly string[],
  grades: Grades,
  k: number = K,
): number {
  const ideal = dcg([...grades.values()].sort((a, b) => b - a).slice(0, k));
  if (ideal === 0) return 0;
  return dcg(ranked.slice(0, k).map((id) => grades.get(id) ?? 0)) / ideal;
}

/** Share of the graded documents (1 or 2) found in the first k. */
export function recall(
  ranked: readonly string[],
  grades: Grades,
  k: number = K,
): number {
  if (grades.size === 0) return 0;
  return ranked.slice(0, k).filter((id) => grades.has(id)).length / grades.size;
}

/** 1 / rank of the first graded document in the first k, or 0. */
export function reciprocalRank(
  ranked: readonly string[],
  grades: Grades,
  k: number = K,
): number {
  const at = ranked.slice(0, k).findIndex((id) => grades.has(id));
  return at < 0 ? 0 : 1 / (at + 1);
}

/** Arithmetic mean, 0 for an empty list. */
export function mean(values: readonly number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((a, b) => a + b, 0) / values.length;
}
