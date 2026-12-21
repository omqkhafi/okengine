---
rule: parallel-independent-awaits
category: Recommended
applies-to: async code that makes more than one independent call
---

# Run independent awaits in parallel, await only when needed

**Recommended.** Applies to: async code that makes more than one independent call.

Sequential awaits add their latencies; parallel ones take the longest. Defer an await to the branch that needs the value.

```ts
// instead of
const a = await readA();
const b = await readB(); // does not depend on a
```

```ts
// prefer
const { a, b } = await Promise.allKeyed({ a: readA(), b: readB() });
```

**How to measure.** Count round trips or sequential awaits per operation (an exact number), then time the operation with `perf-bench` if the number is not obviously decisive.

**Sources**

- [Vercel react-best-practices (MIT)](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices)
- [Accelint accelint-ts-performance (Apache-2.0)](https://github.com/gohypergiant/agent-skills/tree/main/skills/accelint-ts-performance)
- Own: `Promise.allKeyed` is what okengine uses for named parallel results.
