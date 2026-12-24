import { describe, expect, test } from "bun:test";
import { mean, ndcg, recall, reciprocalRank } from "./metrics.ts";
import { loadDocuments, loadQueries } from "./testset.ts";

const grades = new Map([
  ["a", 2],
  ["b", 1],
  ["c", 1],
]);

describe("metrics against hand-computed values", () => {
  test("ndcg", () => {
    // ranked: x(0), a(2), b(1) -> 3/log2(3) + 1/log2(4) = 1.892789 + 0.5
    // ideal:  a(2), b(1), c(1) -> 3 + 0.630930 + 0.5 = 4.130930
    expect(ndcg(["x", "a", "b"], grades)).toBeCloseTo(2.392789 / 4.13093, 6);
    expect(ndcg(["a", "b", "c"], grades)).toBe(1);
    expect(ndcg([], grades)).toBe(0);
  });

  test("ndcg cuts at k", () => {
    // Only the first hit counts at k=1: gain 1 over an ideal gain of 3.
    expect(ndcg(["b", "a"], grades, 1)).toBeCloseTo(1 / 3, 10);
  });

  test("recall counts grades 1 and 2 over all graded", () => {
    expect(recall(["x", "a", "b"], grades)).toBeCloseTo(2 / 3, 10);
    expect(recall(["x", "a"], grades, 1)).toBe(0);
  });

  test("reciprocal rank of the first graded hit", () => {
    expect(reciprocalRank(["x", "y", "c"], grades)).toBeCloseTo(1 / 3, 10);
    expect(reciprocalRank(["x"], grades)).toBe(0);
  });

  test("mean", () => {
    expect(mean([1, 0, 0.5])).toBe(0.5);
    expect(mean([])).toBe(0);
  });
});

describe("test set", () => {
  test("300 documents and 60 queries, every grade on a document that exists", () => {
    const ids = new Set(loadDocuments().map((d) => d.id));
    const queries = loadQueries();
    expect(ids.size).toBe(300);
    expect(queries).toHaveLength(60);
    for (const q of queries) {
      expect(q.grades.size).toBeGreaterThan(0);
      for (const [id, grade] of q.grades) {
        expect(ids.has(id)).toBe(true);
        expect([1, 2]).toContain(grade);
      }
    }
  });
});
