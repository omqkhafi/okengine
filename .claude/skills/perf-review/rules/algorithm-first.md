---
rule: algorithm-first
category: Investigate
applies-to: hot paths listed in PERF.md only
---

# Fix the algorithm before the constant

**Investigate.** Applies to: hot paths listed in PERF.md only.

Repeated `array.find` or `includes` in a loop, and nested scans, cost more than any micro-tweak. A `Set` or `Map` lookup is also the more readable code once the lookup repeats.

```ts
// instead of
for (const id of ids) {
  const row = rows.find((r) => r.id === id); // O(n·m)
}
```

```ts
// prefer
const byId = new Map(rows.map((r) => [r.id, r]));
for (const id of ids) {
  const row = byId.get(id);
}
```

**How to measure.** Count the operations first (an exact number), then run the PERF.md bench for that row with `perf-bench`.

**Sources**

- [Accelint accelint-ts-performance (Apache-2.0)](https://github.com/gohypergiant/agent-skills/tree/main/skills/accelint-ts-performance)
- [Vercel react-best-practices (MIT)](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices)
