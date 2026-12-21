---
rule: barrel-entry
category: Recommended
applies-to: every file; package.json exports
---

# No barrel as a package entry

**Recommended.** Applies to: every file; package.json exports.

Modules load eagerly, so one barrel pulls its whole graph. One `http` import from msw's barrel loads about 123 modules (Schilp); barrels also slow tests and type checks, not only users. The thin `okengine` root and one subpath export per feature is the shape to keep.

```ts
// instead of
export * from "./store";
export * from "./channel";
export * from "./ai"; // package entry: every importer pays for all of it
```

```ts
// prefer
// package.json exports: one subpath per feature
"./store": "./src/elements/store.ts",
"./channel": "./src/elements/channel.ts"
```

**How to measure.** Compare the **build-graph module count** of the export before and after: `bun run perf:l1`, or `Bun.build({ metafile: true })` and count `Object.keys(metafile.inputs)`. This is a build-graph number, not what loads at runtime.

**Sources**

- [The barrel file debacle (Marvin Hagemeister)](https://marvinh.dev/blog/speeding-up-javascript-ecosystem-part-7/)
- [A practical guide against barrel files for library authors (Pascal Schilp)](https://dev.to/thepassle/a-practical-guide-against-barrel-files-for-library-authors-118c)
- [Faster builds when removing barrel files (Atlassian)](https://www.atlassian.com/blog/atlassian-engineering/faster-builds-when-removing-barrel-files)
