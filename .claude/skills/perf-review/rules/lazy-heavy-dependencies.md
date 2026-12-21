---
rule: lazy-heavy-dependencies
category: Recommended
applies-to: import sites of large or optional packages
---

# Load heavy or optional dependencies lazily

**Recommended.** Applies to: import sites of large or optional packages.

A dependency used behind one feature should cost nothing for callers who never use that feature. Keep the import behind the feature with `await import()`, as okengine does for drivers and optional peers.

```ts
// instead of
import { parse } from "some-heavy-parser"; // top of a file most apps import
```

```ts
// prefer
async function parseSource(text: string) {
  const { parse } = await import("some-heavy-parser");
  return parse(text);
}
```

**How to measure.** Measure cold import (`bun run budgets`, cold start row) and the export's gzip bytes before and after. If neither moves, keep the simpler static import.

**Sources**

- [Vercel react-best-practices (MIT)](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices)
- Own: okengine edge profile and cold-start budget (AGENTS.md: kernel under 17 kB, cold start under 75 ms).
