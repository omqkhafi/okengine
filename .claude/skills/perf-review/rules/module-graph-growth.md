---
rule: module-graph-growth
category: Investigate
applies-to: imports added in the diff; module count per export
---

# A new circular import or a jump in the module count

**Investigate.** Applies to: imports added in the diff; module count per export.

Cycles and sudden graph growth usually mean a feature leaked into a shared module. Small moves come from internal file splits, so the flag needs 3 or more modules and over 5%.

```ts
// instead of
// a.ts imports b.ts, b.ts imports a.ts
// or: a shared util now imports the whole store
```

```ts
// prefer
// move the shared part to a leaf module both import
```

**How to measure.** `bun run perf:l1` prints the build-graph module count per export and flags the move. Find the new edge with the metafile `inputs[...].imports`.

**Sources**

- [The barrel file debacle (Marvin Hagemeister)](https://marvinh.dev/blog/speeding-up-javascript-ecosystem-part-7/)
- Own: PERF.md threshold table.
