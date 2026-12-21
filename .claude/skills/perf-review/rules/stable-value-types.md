---
rule: stable-value-types
category: Investigate
applies-to: hot paths listed in PERF.md only
---

# Stable value types at a measured hot site

**Investigate.** Applies to: hot paths listed in PERF.md only.

The optimizing tiers speculate on the types they have seen and exit when a check fails; repeated exits throw the optimized code away. Mixing ints, doubles, strings and `undefined` at one site invites that. Warm up before measuring.

```ts
// instead of
let n = 0;
n = cond ? 1.5 : "none"; // number then string at one site
```

```ts
// prefer
let n = 0;
n = cond ? 1.5 : -1; // one type; use a sentinel
```

**How to measure.** Run the bench with warm-up (mitata does) and compare base against PR with `perf-bench`.

**Sources**

- [Speculation in JavaScriptCore (Filip Pizlo, WebKit)](https://webkit.org/?p=10308)
- Own: Also: do not carry V8 folklore over. The old "optimization killer" lists came from Crankshaft, which TurboFan replaced in V8 5.9 (2017), and Bun runs on JavaScriptCore. Measure on Bun first. See [v8 blog](https://v8.dev/blog/launching-ignition-and-turbofan).
