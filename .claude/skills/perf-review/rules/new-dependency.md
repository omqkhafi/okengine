---
rule: new-dependency
category: Investigate
applies-to: package.json `dependencies`
---

# A new runtime dependency

**Investigate.** Applies to: package.json `dependencies`.

Each runtime dependency is a long-term cost to review, update and ship. Check whether the platform (`Bun.*`, `node:` via `fx`, web APIs) or a lighter package already does the job. Never rebuild what exists at high quality either; this is a check, not a ban.

```ts
// instead of
"dependencies": { "left-pad": "^1.3.0" }
```

```ts
// prefer
// use String.prototype.padStart, or a Bun native client (Bun.sql, Bun.redis, Bun.S3)
```

**How to measure.** Gzip delta of the export that imports it (`bun run perf:l1`) and the e18e replacement lists. `perf-report` flags any new `dependencies` entry.

**Sources**

- [e18e module-replacements (MIT)](https://github.com/es-tooling/module-replacements)
- Own: AGENTS.md governing rule: adopt, don't reinvent; bind natively.
