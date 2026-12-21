---
rule: analyzable-import-paths
category: Recommended
applies-to: dynamic `import()` and `require()` calls
---

# Static, analyzable import paths

**Recommended.** Applies to: dynamic `import()` and `require()` calls.

A bundler can only follow a path it can read. A computed path forces it to include a whole directory or give up, and hides the real graph from the module count.

```ts
// instead of
const mod = await import(`./drivers/${name}.ts`); // bundler cannot see which
```

```ts
// prefer
const loaders = {
  postgres: () => import("./drivers/postgres.ts"),
  redis: () => import("./drivers/redis.ts"),
} as const;
const mod = await loaders[name]();
```

**How to measure.** Build the export with `Bun.build({ metafile: true })` and compare the input list.

**Sources**

- [Vercel react-best-practices (MIT)](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices)
