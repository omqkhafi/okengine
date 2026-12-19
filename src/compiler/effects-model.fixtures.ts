/**
 * Call patterns of the OKModel client, shared by the inference table test and
 * the guard-parity test: the same source is inferred and then run.
 */

import { spyOn } from "bun:test";

import { extractFromSources } from "./extract.ts";

/** What a flow declares once, so every pattern is one `do` body. */
export const PRELUDE = `
  import { on, flow, http, store } from "okengine";
  import { raw, trusted, fragment } from "okmodel/pg";
  import { appSchema } from "./schema";
  export const db = store.sql("db", { schema: appSchema });
  export const other = store.sql("other", { schema: appSchema });
`;

export interface InferredSet {
  reads?: readonly string[];
  writes?: readonly string[];
}

/** Effects the compiler infers for one `do` body, and what it warned about. */
export async function infer(
  body: string,
  extra = "",
  plane?: "operator",
): Promise<{ effects: InferredSet; warnings: string[] }> {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const manifest = await extractFromSources({
      "src/app.ts": `import { oke } from "okengine"; export const app = oke({ name: "m" });`,
      "src/flows/m.ts": `
        ${PRELUDE}
        ${extra}
        export const f = on(http.get("/m"), flow("m.run", { ${plane ? `plane: "${plane}", ` : ""}do: async (_input, fx) => { ${body} } }));
      `,
    });
    const found = manifest.flows?.["m.run"]?.effects ?? {};
    return {
      effects: {
        ...(found.reads ? { reads: [...found.reads].sort() } : {}),
        ...(found.writes ? { writes: [...found.writes].sort() } : {}),
      },
      warnings: warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("OKE1902")),
    };
  } finally {
    warn.mockRestore();
  }
}

export interface Pattern {
  readonly name: string;
  readonly body: string;
  readonly extra?: string;
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
  /**
   * Not run by the parity test: the method needs a table feature the fixture
   * schema lacks (`archive`, `move`), or the scoped client has no such member
   * at run time (`with`). Inference is still checked.
   */
  readonly staticOnly?: true;
  /** `trusted()` is refused in a user-facing flow (OKE1852), so a raw pattern runs on the operator plane. */
  readonly plane?: "operator";
}

/** The audit's call patterns, each with the effects the guard will see at run time. */
export const PATTERNS: readonly Pattern[] = [
  {
    name: "direct find",
    body: `return fx.store(db).tasks.find({ limit: 5 });`,
    reads: ["sql:tasks"],
  },
  {
    name: "direct insert",
    body: `await fx.store(db).tasks.insert({ title: "x" });`,
    writes: ["sql:tasks"],
  },
  {
    name: "bound client",
    body: `const s = fx.store(db); const rows = await s.tasks.find({ limit: 1 }); await s.projects.insert({ name: rows.length });`,
    reads: ["sql:tasks"],
    writes: ["sql:projects"],
  },
  {
    name: "destructured tables",
    body: `const { tasks, projects } = fx.store(db); await tasks.find({ limit: 1 }); await projects.update({ where: { id: 1 }, set: { name: "n" } });`,
    reads: ["sql:tasks"],
    writes: ["sql:projects"],
  },
  {
    name: "destructured with rename",
    body: `const { tasks: t } = fx.store(db); await t.count({});`,
    reads: ["sql:tasks"],
  },
  {
    name: "destructured from a bound client",
    body: `const s = fx.store(db); const { tasks } = s; await tasks.delete({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
  },
  {
    name: "table alias",
    body: `const t = fx.store(db).tasks; await t.one({ where: { id: 1 } }); await t.insert({ title: "a" });`,
    reads: ["sql:tasks"],
    writes: ["sql:tasks"],
  },
  {
    name: "page and aggregate are reads",
    body: `const { tasks } = fx.store(db); await tasks.page({ limit: 5 }); await tasks.aggregate({ select: { n: { count: true } } }); await tasks.exists({ where: { id: 1 } });`,
    reads: ["sql:tasks"],
  },
  {
    name: "archive is a write",
    body: `await fx.store(db).tasks.archive({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
    staticOnly: true,
  },
  {
    name: "restore is a write",
    body: `await fx.store(db).tasks.restore({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
    staticOnly: true,
  },
  {
    name: "sync is a write",
    body: `await fx.store(db).tasks.sync({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
  },
  {
    name: "move is a write",
    body: `await fx.store(db).tasks.move({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
    staticOnly: true,
  },
  {
    name: "refresh is a write",
    body: `await fx.store(db).tasks.refresh({ where: { id: 1 } });`,
    writes: ["sql:tasks"],
    staticOnly: true,
  },
  {
    name: "find with lock is a write",
    body: `await fx.store(db).tasks.find({ where: { id: 1 }, lock: "update" });`,
    writes: ["sql:tasks"],
  },
  {
    name: "tx callback",
    body: `await fx.store(db).tx(async (tx) => { await tx.tasks.insert({ title: "a" }); await tx.projects.find({ limit: 1 }); });`,
    reads: ["sql:projects"],
    writes: ["sql:tasks"],
  },
  {
    name: "tx callback with a destructured parameter",
    body: `await fx.store(db).tx(async ({ tasks }) => { await tasks.delete({ where: { id: 1 } }); });`,
    writes: ["sql:tasks"],
  },
  {
    name: "nested tx",
    body: `const s = fx.store(db); await s.tx(async (tx) => { await tx.tasks.insert({ title: "a" }); await tx.tx(async (inner) => { await inner.projects.update({ where: { id: 1 }, set: { name: "n" } }); }); });`,
    writes: ["sql:projects", "sql:tasks"],
  },
  {
    name: "with and scope handles",
    body: `const s = fx.store(db).with({ statement_timeout: "1s" }); await s.tasks.find({ limit: 1 });`,
    reads: ["sql:tasks"],
    staticOnly: true,
  },
  {
    name: "table() by name",
    body: `await fx.store(db).table("projects").find({ limit: 1 });`,
    reads: ["sql:projects"],
  },
  {
    name: "literal computed key",
    body: `await fx.store(db)["tasks"].count({});`,
    reads: ["sql:tasks"],
  },
  {
    name: "two stores stay apart",
    body: `await fx.store(db).tasks.find({ limit: 1 }); await fx.store(other).tasks.insert({ title: "a" });`,
    reads: ["sql:tasks"],
    writes: ["sql:tasks"],
  },
  {
    name: "local helper given the client",
    extra: `async function load(s) { return s.tasks.find({ limit: 1 }); }`,
    body: `await load(fx.store(db));`,
    reads: ["sql:tasks"],
  },
  {
    name: "local helper given fx",
    extra: `async function load(fx) { return fx.store(db).projects.find({ limit: 1 }); }`,
    body: `await load(fx);`,
    reads: ["sql:projects"],
  },
  {
    name: "helper called twice with different tables",
    extra: `async function first(t) { return t.find({ limit: 1 }); }`,
    body: `const s = fx.store(db); await first(s.tasks); await first(s.projects);`,
    reads: ["sql:projects", "sql:tasks"],
  },
  {
    name: "batch is a store-level write",
    body: `const { tasks } = fx.store(db); await fx.store(db).batch([tasks.insert({ title: "a" })]);`,
    writes: ["sql:db", "sql:tasks"],
  },
  {
    name: "raw is the raw effect",
    body: `const client = fx.store(db); await raw(trusted(client.projects, "shared table"), Row, "read", fragment\`select 1 as n\`);`,
    extra: `class Row { n = 0 }`,
    plane: "operator",
    writes: ["sql:db:raw"],
  },
  {
    name: "calls inside loops, branches and closures",
    body: `const s = fx.store(db); for (const id of [1, 2]) { if (id > 1) { await s.tasks.delete({ where: { id } }); } } await Promise.all([1].map(async () => s.projects.find({ limit: 1 })));`,
    reads: ["sql:projects"],
    writes: ["sql:tasks"],
  },
  {
    name: "type assertions and non-null around the client",
    body: `const s = (fx.store(db) as unknown as Record<string, any>); await s!.tasks.find({ limit: 1 });`,
    reads: ["sql:tasks"],
  },
];
