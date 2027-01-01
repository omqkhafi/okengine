import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { STORE_TEXT } from "../lib/store-text.ts";
import { QueryResults } from "./query-results.tsx";

const render = (emptyText?: string): string =>
  renderToStaticMarkup(
    <QueryResults rows={[]} error={null} pending={false} {...(emptyText ? { emptyText } : {})} />,
  );

describe("QueryResults with no rows", () => {
  test("says a query returned none", () => {
    expect(render()).toContain("Query returned 0 rows.");
  });

  test("says what a write without RETURNING means, not that it matched nothing", () => {
    const { noReturnedRows } = STORE_TEXT;
    const html = render(noReturnedRows);
    expect(html).toContain(noReturnedRows);
    expect(html).not.toContain("Query returned 0 rows.");
  });
});
