---
rule: per-call-allocation
category: Investigate
applies-to: hot paths listed in PERF.md only
---

# Per-call allocation or per-character string building

**Investigate.** Applies to: hot paths listed in PERF.md only.

Where a benchmark shows the cost, one allocation per call and building a string one character at a time are the usual causes. The `okid()` rewrite in #123 is the worked example: a pooled random-byte buffer, offset reads, one decode.

```ts
// instead of
let out = "";
for (let i = 0; i < 21; i++) out += alphabet[bytes[i] & 63]; // 21 concatenations
```

```ts
// prefer
// write char codes into a reused scratch buffer, decode once
return scratch.toString("latin1", 0, 21); // scratch is a reused Buffer
```

**How to measure.** `bun src/kernel/ids.bench.ts` (absolute ns plus the `crypto.randomUUID()` baseline). Pooling and buffer reuse add shared mutable state: keep them only inside a listed hot path with a measured gain.

**Sources**

- [Addy Osmani performance-optimization (MIT)](https://github.com/addyosmani/agent-skills/tree/main/skills/performance-optimization)
- Own: PR #123.
