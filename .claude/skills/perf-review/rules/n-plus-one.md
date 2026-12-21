---
rule: n-plus-one
category: Avoid
applies-to: OKModel, OKDriver and OKE store code
---

# N+1 queries

**Avoid.** Applies to: OKModel, OKDriver and OKE store code.

One query per item turns a list into N round trips. A round trip is the unit users feel and it is an exact number, so it is also the metric: any increase in round trips per operation is a flag in OKModel and OKDriver.

```ts
// instead of
for (const order of orders) {
  order.customer = await db.customers.get(order.customerId);
}
```

```ts
// prefer
const customers = await db.customers.getMany(orders.map((o) => o.customerId));
```

**How to measure.** Count statements per operation with a counting driver in a test (deterministic, assertable). No timing needed.

**Sources**

- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
- [Pipelining queries on PostgreSQL (AWS)](https://aws.amazon.com/blogs/database/improve-app-performance-through-pipelining-queries-to-amazon-rds-for-postgresql-and-amazon-aurora-postgresql)
