---
rule: batch-round-trips
category: Recommended
applies-to: OKModel, OKDriver and OKE store code
---

# Batch or pipeline independent statements

**Recommended.** Applies to: OKModel, OKDriver and OKE store code.

Independent statements can share one round trip (PostgreSQL pipeline mode, a multi-row insert). The AWS article's figure of 10 s down to 0.2 s of network wait for 50 queries at 200 ms latency is an illustration, not a benchmark.

```ts
// instead of
for (const r of rows) await sql`insert into t values (${r})`;
```

```ts
// prefer
await sql`insert into t ${sql(rows)}`;
```

**How to measure.** Round trips per operation, exact. Then bytes per operation.

**Sources**

- [Pipelining queries on PostgreSQL (AWS)](https://aws.amazon.com/blogs/database/improve-app-performance-through-pipelining-queries-to-amazon-rds-for-postgresql-and-amazon-aurora-postgresql)
- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
