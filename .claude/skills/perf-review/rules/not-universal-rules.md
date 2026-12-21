---
rule: not-universal-rules
category: Investigate
applies-to: hot paths listed in PERF.md only
---

# Not universal rules

These are **not** rules for okengine code. Each is at most an **Investigate** item inside a hot path listed in PERF.md, and only where a measurement shows the cost. Each can add shared mutable state, memory retention or maintenance cost, and the readable version is the default.

| Folk rule                           | Why it is not universal                                                                                                                                                       |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Avoid closures                      | Closures are cheap in JavaScriptCore; they make code smaller and easier to read. Allocation only matters in a measured loop.                                                  |
| Avoid creating or chaining arrays   | `map().filter()` reads better than a manual loop and costs nothing visible outside a measured hot loop. A manual loop replaces a readable chain only with a number behind it. |
| Reuse or pool buffers and objects   | Adds shared mutable state and retention. `okid()` pools bytes because #123 measured it; that is evidence, not precedent.                                                      |
| Identical object shapes everywhere  | Matters at a hot site that a benchmark shows. See [object-shape-stability](object-shape-stability.md).                                                                        |
| Never `try/catch` in a hot path     | A V8 Crankshaft-era rule. TurboFan has optimized the whole language since V8 5.9 (2017) and Bun runs on JavaScriptCore. Measure on Bun before believing it.                   |
| Hoist every expression out of loops | The engine already hoists most of it. Do it only where a profile points at the line.                                                                                          |

Sources

- [Accelint accelint-ts-performance](https://github.com/gohypergiant/agent-skills/tree/main/skills/accelint-ts-performance): states several of these as absolutes; this skill does not adopt them.
- [Launching Ignition and TurboFan (V8)](https://v8.dev/blog/launching-ignition-and-turbofan)
- [Speculation in JavaScriptCore (Filip Pizlo, WebKit)](https://webkit.org/?p=10308)
