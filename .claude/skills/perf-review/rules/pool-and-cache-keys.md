---
rule: pool-and-cache-keys
category: Recommended
applies-to: connection setup; any cache
---

# One pool per process; cache keys carry tenant and permissions

**Recommended.** Applies to: connection setup; any cache.

A pool per request exhausts the server. A cache key without the tenant or the permission set serves one caller's data to another, which is a correctness bug before it is a performance one.

```ts
// instead of
const sql = new SQL(url); // inside the request handler
cache.set(`order:${id}`, order);
```

```ts
// prefer
const sql = shared.sql; // created once
cache.set(`${tenantId}:${roleKey}:order:${id}`, order);
```

**How to measure.** Connection count under load (exact). For caches, a test that reads as two tenants.

**Sources**

- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
