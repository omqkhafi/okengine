---
rule: package-shape
category: Recommended
applies-to: only when package.json or an entry file changes
---

# Package shape stays accurate

**Recommended.** Applies to: only when package.json or an entry file changes.

`sideEffects`, `exports` and `types` must describe what the files do. A wrong `sideEffects: false` breaks consumers; a missing subpath export forces them through a barrel.

```ts
// instead of
"sideEffects": false  // while a file registers something on import
```

```ts
// prefer
"sideEffects": false  // and no exported file touches global state on import
```

**How to measure.** `bun scripts/check-pack.ts` (blocking in the `pack` job) packs the tarball, installs it in a fresh project and imports every subpath. publint and Are the Types Wrong are the same family of checks for packages that run them.

**Sources**

- [A practical guide against barrel files for library authors (Pascal Schilp)](https://dev.to/thepassle/a-practical-guide-against-barrel-files-for-library-authors-118c)
