---
rule: unbounded-list-queries
category: Avoid
applies-to: OKModel, OKDriver and OKE store code
---

# Unbounded list queries

**Avoid.** Applies to: OKModel, OKDriver and OKE store code.

A list with no limit returns the whole table as it grows. Bound it, and page with a stable order. Run `EXPLAIN ANALYZE` before adding an index for it.

```ts
// instead of
const all = await db.orders.list({ where: { status: "open" } });
```

```ts
// prefer
const page = await db.orders.list({ where: { status: "open" }, limit: 100, after: cursor });
```

**How to measure.** `EXPLAIN ANALYZE` on the real query; rows returned at 10× the data size.

**Sources**

- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
