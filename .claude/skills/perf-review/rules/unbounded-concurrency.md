---
rule: unbounded-concurrency
category: Avoid
applies-to: fan-out over user-sized input
---

# Unbounded queues or concurrency

**Avoid.** Applies to: fan-out over user-sized input.

`Promise.all(items.map(...))` over an input the caller sizes opens as many sockets or statements as there are items and exhausts a pool.

```ts
// instead of
await Promise.all(rows.map((r) => insert(r))); // 100k rows → 100k statements
```

```ts
// prefer
for (const chunk of chunks(rows, 500)) await insertMany(chunk);
```

**How to measure.** Count concurrent operations at the peak (exact), and run the workload against a pool of realistic size.

**Sources**

- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
- [Accelint accelint-ts-performance (Apache-2.0)](https://github.com/gohypergiant/agent-skills/tree/main/skills/accelint-ts-performance)
