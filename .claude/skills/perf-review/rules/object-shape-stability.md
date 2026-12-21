---
rule: object-shape-stability
category: Investigate
applies-to: hot paths listed in PERF.md only
---

# Stable object shapes at a measured hot site

**Investigate.** Applies to: hot paths listed in PERF.md only.

Objects built with the same keys in the same order share a shape, and a property access that sees one shape stays fast. JavaScriptCore calls shapes Structures. Adding keys later or deleting them splits shapes. This is an Investigate item inside a measured hot path, not a rule for all code.

```ts
// instead of
const a = { id };
a.name = name; // shape differs by call path
delete a.tmp;
```

```ts
// prefer
const a = { id, name, tmp: undefined }; // one literal, one shape
```

**How to measure.** Benchmark the function with `perf-bench`; for a function that keeps falling out of optimized code check `numberOfDFGCompiles` and `reoptimizationRetryCount` from `bun:jsc`.

**Sources**

- [Shapes and Inline Caches (Mathias Bynens)](https://mathiasbynens.be/notes/shapes-ics)
- [Speculation in JavaScriptCore (Filip Pizlo, WebKit)](https://webkit.org/?p=10308)
