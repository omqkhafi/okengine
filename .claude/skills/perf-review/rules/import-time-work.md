---
rule: import-time-work
category: Avoid
applies-to: top level of any module reachable from a published export
---

# No I/O or global registration at import time

**Avoid.** Applies to: top level of any module reachable from a published export.

Top-level work runs for every importer, on every cold start, whether or not the feature is used. `"sideEffects": false` in package.json is a promise this rule keeps.

```ts
// instead of
const config = await Bun.file("./config.json").json(); // runs on import
globalRegistry.set("x", impl);
```

```ts
// prefer
export function createThing() {
  // work happens when the caller asks for it
}
```

**How to measure.** Cold start row of `bun run budgets` (report-only flag at 2× the stored value) and `bun scripts/check-pack.ts` (blocking: import every subpath from a packed install).

**Sources**

- Own: OKE cold-start budget and the `sideEffects: false` package shape.
