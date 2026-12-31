/**
 * The schema and flows `search.test.ts` searches: `searchText()` over a title
 * and a body, with column tenancy, `rlsTenancy`, or none.
 */
import { index, not, schema, table, t } from "okmodel/pg";
import { columnTenancy, rlsTenancy } from "okmodel/tenancy";

import { flow } from "../../kernel/flow.ts";
import type { Binding } from "../../kernel/on.ts";
import { http } from "../../kernel/triggers.ts";
import { okeAuthTables, okeTables, okeTenantTables } from "../../tables/index.ts";
import { sql } from "./declare.ts";
import { arabicEnglish, searchFor, searchText, type SearchLanguageChoice } from "./search.ts";
import { okeSession, type OkeSessionOptions } from "./session.ts";

/** How the schema isolates tenants. */
export type SearchTenancy = "none" | "column" | "rls";

/** The tables. `.global()` belongs on the index only when the schema sets tenancy. */
export function searchTables(tenancy: SearchTenancy, choice: SearchLanguageChoice = {}) {
  const articles = table(
    "articles",
    {
      id: t.text().primaryKey(),
      title: t.text(),
      body: t.text().nullable(),
      search: searchText({ title: "A", body: "B" }, choice),
    },
    {
      indexes: (c) => {
        const words = index(c.search).using("gin");
        return [
          tenancy === "none" ? words : words.global("search finds words first, then the tenant"),
        ];
      },
    },
  );
  return [articles];
}

/**
 * Build the schema and its session.
 *
 * @param tenancy - Tenancy kind
 * @param keys - Signing keys of the session
 */
export function searchSchema(tenancy: SearchTenancy, keys: OkeSessionOptions["keys"]) {
  const session = okeSession({ keys });
  const tables = searchTables(tenancy);
  const key = { key: "tenantId", type: "text" } as const;
  const appSchema = schema({
    // The engine tables set tenancy themselves, so a schema without one has none.
    tables:
      tenancy === "none" ? tables : [...okeTables, ...okeAuthTables, ...okeTenantTables, ...tables],
    searchLanguages: [arabicEnglish],
    ...(tenancy === "none"
      ? {}
      : { tenancy: tenancy === "column" ? columnTenancy(key) : rlsTenancy(key) }),
    session,
  });
  return { schema: appSchema, session };
}

interface Row {
  readonly id: string;
  readonly title: string;
}

/** The part of the flow's client the flows use. */
interface Articles {
  readonly articles: {
    find(options: object): Promise<Row[]>;
    count(options: object): Promise<number>;
    insert(rows: object[]): Promise<unknown>;
    update(options: object): Promise<unknown>;
  };
}

/**
 * The store and the flows that read and write it through `fx.store(db)`.
 *
 * @param appSchema - A schema of {@link searchSchema}
 */
export function searchApp(appSchema: ReturnType<typeof searchSchema>["schema"]) {
  const db = sql("app", { schema: appSchema });
  const client = (fx: { store(d: typeof db): unknown }) => fx.store(db) as unknown as Articles;
  const binding = (
    name: string,
    run: (input: any, store: Articles) => Promise<unknown>,
  ): Binding => ({
    trigger: http.post(`/${name}`).public(),
    flow: flow(`articles.${name}`, {
      do: (input: unknown, fx) => run(input, client(fx)),
    }),
  });
  const bindings: Binding[] = [
    binding("add", (input: { rows: object[] }, store) => store.articles.insert(input.rows)),
    binding("rename", (input: { id: string; title: string }, store) =>
      store.articles.update({ where: { id: input.id }, set: { title: input.title } }),
    ),
    binding("search", (input: { q: string; id?: string }, store) =>
      store.articles.find({
        search: searchFor(input.q),
        ...(input.id === undefined ? {} : { where: { id: input.id } }),
        limit: 20,
      }),
    ),
    binding("count", (input: { q: string }, store) =>
      store.articles.count({ search: searchFor(input.q) }),
    ),
    // Filtering by a match, in the order the caller names.
    binding("where", (input: { q: string }, store) =>
      store.articles.find({
        search: searchFor(input.q),
        where: { id: not("mix") },
        orderBy: { id: "asc" },
        limit: 20,
      }),
    ),
  ];
  return { db, bindings };
}
