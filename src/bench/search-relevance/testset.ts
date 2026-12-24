/**
 * Loader for the pipe-separated test set in `testset/`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Doc {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}

/** Which language split a query belongs to. */
export type Group = "ar" | "en" | "mixed";

export interface Query {
  readonly id: string;
  readonly group: Group;
  readonly cases: string;
  readonly text: string;
  readonly grades: ReadonlyMap<string, number>;
}

/** Non-comment lines of one file, split on `|`. */
function rows(file: string): string[][] {
  return readFileSync(join(import.meta.dir, "testset", file), "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split("|"));
}

/** All documents: Arabic, English, then mixed. */
export function loadDocuments(): Doc[] {
  return ["documents-ar.psv", "documents-en.psv", "documents-mixed.psv"]
    .flatMap(rows)
    .map(([id, title, body]) => ({ id: id!, title: title!, body: body! }));
}

/** All queries with their graded answers. */
export function loadQueries(): Query[] {
  return rows("queries.psv").map(([id, group, cases, text, grades]) => ({
    id: id!,
    group: group as Group,
    cases: cases!,
    text: text!,
    grades: new Map(
      grades!.split(",").map((pair) => {
        const [doc, grade] = pair.split(":");
        return [doc!, Number(grade)] as const;
      }),
    ),
  }));
}
