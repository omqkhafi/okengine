/**
 * Which cells of a SQL box result come from a personal column.
 *
 * `readSql()` and `writeSql()` return the driver's text and no column origin, so the
 * origin is read off the statement. Only one plain shape is traced: one `SELECT` (or
 * `TABLE`, or the `RETURNING` of one write) over tables the schema declares, with
 * functions known to return only what they are given. Anything else that can reach a
 * personal column is not traced, and the caller masks every cell.
 *
 * It decides masking only. It is never what lets a statement run.
 */
import { sqlTokens, type SqlToken } from "../sql-statement.ts";

/** One table the schema declares. */
export interface TracedTable {
  /** Schema the table lives in, when the declaration names one. */
  readonly schema: string | undefined;
  /** Every column. */
  readonly columns: ReadonlySet<string>;
  /** Its personal columns. */
  readonly personal: ReadonlySet<string>;
}

/** What the text says about its result. */
export type SqlTrace =
  | {
      readonly traced: true;
      /** Which of the result's columns to mask, by position. */
      readonly mask: (columns: readonly string[]) => readonly boolean[];
    }
  | { readonly traced: false };

const UNTRACED: SqlTrace = { traced: false };
const CLEAN: SqlTrace = { traced: true, mask: (columns) => columns.map(() => false) };

/** Functions that return nothing but what they are given, or a fact about the server. */
const FUNCTIONS = new Set(
  (
    "abs age array_agg array_length array_to_string avg btrim cardinality cast ceil ceiling char_length " +
    "coalesce concat concat_ws count current_database current_setting date_part date_trunc decode " +
    "dense_rank encode every extract first_value floor format generate_series greatest initcap " +
    "json_agg json_build_object jsonb_agg jsonb_array_elements jsonb_array_length " +
    "jsonb_build_object jsonb_object_keys jsonb_pretty jsonb_typeof lag last_value lead least left " +
    "length lower lpad ltrim max md5 min mod now nullif pg_relation_size pg_size_pretty " +
    "pg_total_relation_size position quote_literal rank regexp_replace replace right round " +
    "row_number row_to_json rpad rtrim split_part string_agg strpos substr substring sum to_char " +
    "to_date to_json to_jsonb to_number to_timestamp translate trim trunc unnest upper version " +
    "bool_and bool_or overlay octet_length repeat reverse starts_with"
  ).split(" "),
);

/** Words a `(` can follow without being a function call. */
const KEYWORDS = new Set(
  (
    "all and any array as between by case conflict distinct do else end except exists filter for " +
    "from group having ilike in intersect into is join lateral like limit materialized not offset " +
    "on only or order over returning row select set similar some table then union update using " +
    "values when where window with within"
  ).split(" "),
);

/** Words that end a table reference, so they are not its alias. */
const NOT_ALIAS = new Set(
  (
    "cross default except fetch for from full group having inner intersect join left limit natural " +
    "offset on order outer overriding returning right set union using values when where window"
  ).split(" "),
);

/** Words that end a select list. */
const LIST_END = new Set(
  "except fetch for from group having intersect limit offset order union where window".split(" "),
);

/** Catalogs that hold names and shapes, no row of the app's data and no query text. */
const CATALOGS = new Set(
  (
    "pg_attribute pg_class pg_extension pg_indexes pg_locks pg_namespace pg_policies pg_roles " +
    "pg_tables"
  ).split(" "),
);

const isName = (token: SqlToken | undefined): token is SqlToken =>
  token?.kind === "word" || token?.kind === "ident";
const is = (token: SqlToken | undefined, text: string): boolean =>
  token !== undefined && token.kind !== "ident" && token.kind !== "string" && token.text === text;

/** One table reference of the text. */
interface Relation {
  /** The name it is referred to by. */
  readonly alias: string;
  readonly name: string;
  /** Absent for a catalog, whose columns are not declared. */
  readonly columns?: ReadonlySet<string>;
  readonly personal: ReadonlySet<string>;
}

interface Parsed {
  readonly tokens: readonly SqlToken[];
  readonly depths: readonly number[];
  /** Index of the `)` of each `(`. */
  readonly closes: ReadonlyMap<number, number>;
}

function parse(text: string): Parsed {
  const tokens = sqlTokens(text);
  const depths: number[] = [];
  const closes = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach((token, at) => {
    if (is(token, ")")) {
      const from = open.pop();
      if (from !== undefined) closes.set(from, at);
    }
    depths.push(open.length);
    if (is(token, "(")) open.push(at);
  });
  return { tokens, depths, closes };
}

/** True at a `from` that belongs to `extract()`, `substring()`, `trim()` or `is distinct from`. */
function notAClause({ tokens, depths }: Parsed, at: number): boolean {
  if (is(tokens[at - 1], "distinct")) return true;
  for (let i = at - 1; i >= 0; i -= 1) {
    if (depths[i]! >= depths[at]! || !is(tokens[i], "(")) continue;
    const name = tokens[i - 1]?.text;
    return name === "extract" || name === "substring" || name === "trim" || name === "overlay";
  }
  return false;
}

/** Names `WITH` gives its queries. */
function cteNames({ tokens, closes }: Parsed): Set<string> {
  const names = new Set<string>();
  tokens.forEach((token, at) => {
    if (!isName(token)) return;
    const before = tokens[at - 1];
    if (!is(before, "with") && !is(before, "recursive") && !is(before, ",")) return;
    let next = at + 1;
    if (is(tokens[next], "(")) next = (closes.get(next) ?? tokens.length) + 1;
    if (!is(tokens[next], "as")) return;
    next += 1;
    if (is(tokens[next], "not")) next += 1;
    if (is(tokens[next], "materialized")) next += 1;
    if (is(tokens[next], "(")) names.add(token.text);
  });
  return names;
}

/**
 * Every table the text reads or writes. `undefined` when one is not a table the
 * schema declares: a view, a function or a catalog could show anything.
 */
function relationsOf(
  parsed: Parsed,
  catalog: ReadonlyMap<string, TracedTable>,
): Relation[] | undefined {
  const { tokens, closes } = parsed;
  const ctes = cteNames(parsed);
  const found: Relation[] = [];
  let unknown = false;

  /** Read `[only] [schema.]name [[as] alias]`, and on through a comma list. */
  const read = (from: number, list: boolean): void => {
    let at = from;
    for (;;) {
      if (is(tokens[at], "only")) at += 1;
      if (is(tokens[at], "lateral")) at += 1;
      const first = tokens[at];
      if (is(first, "(")) {
        // A join in parentheses. A sub-query's own `from` is read by the walk.
        const inner = tokens[at + 1];
        if (!is(inner, "select") && !is(inner, "with") && !is(inner, "values")) read(at + 1, list);
        at = (closes.get(at) ?? tokens.length) + 1;
        if (is(tokens[at], "as")) at += 1;
        const label = tokens[at];
        if (isName(label) && !(label.kind === "word" && NOT_ALIAS.has(label.text))) at += 1;
        if (is(tokens[at], "(")) at = (closes.get(at) ?? tokens.length) + 1;
        if (!list || !is(tokens[at], ",")) return;
        at += 1;
        continue;
      }
      if (!isName(first)) return;
      let name = first.text;
      let space: string | undefined;
      if (is(tokens[at + 1], ".") && isName(tokens[at + 2])) {
        space = name;
        name = tokens[at + 2]!.text;
        at += 2;
      }
      at += 1;
      const call = is(tokens[at], "(") && list;
      let alias = name;
      if (is(tokens[at], "as")) at += 1;
      const word = tokens[at];
      if (!call && isName(word) && !(word.kind === "word" && NOT_ALIAS.has(word.text))) {
        alias = word.text;
        at += 1;
      }
      const table = catalog.get(name);
      // `from people as p (a, b)` renames the columns: a name says nothing any more.
      if (!call && list && is(tokens[at], "(")) unknown = true;
      if (call) {
        // A function in `from`: the walk over calls judges it.
      } else if (space === "information_schema" || (space === "pg_catalog" && CATALOGS.has(name))) {
        found.push({ alias, name, personal: new Set() });
      } else if (space === undefined && CATALOGS.has(name) && table === undefined) {
        found.push({ alias, name, personal: new Set() });
      } else if (space === undefined && ctes.has(name)) {
        found.push({ alias, name, personal: new Set() });
      } else if (
        table !== undefined &&
        (space === undefined || space === (table.schema ?? "public"))
      ) {
        found.push({ alias, name, columns: table.columns, personal: table.personal });
      } else unknown = true;
      if (!list || !is(tokens[at], ",")) return;
      at += 1;
    }
  };

  tokens.forEach((token, at) => {
    if (token.kind !== "word") return;
    const previous = tokens[at - 1];
    if (token.text === "from" && !notAClause(parsed, at)) read(at + 1, true);
    else if (token.text === "join") read(at + 1, true);
    else if (token.text === "table" && at === 0) read(at + 1, false);
    // `delete … using t` and `merge … using t`; `join … using (…)` names columns.
    else if (token.text === "using" && !is(tokens[at + 1], "(")) read(at + 1, true);
    else if (token.text === "into") read(at + 1, false);
    else if (token.text === "update" && !is(previous, "do") && !is(previous, "for")) {
      read(at + 1, false);
    }
  });
  // A personal table named where no reference was read: the walk missed something.
  const missed = tokens.some(
    (token) =>
      isName(token) &&
      (catalog.get(token.text)?.personal.size ?? 0) > 0 &&
      !found.some((relation) => relation.name === token.text || relation.alias === token.text),
  );
  return unknown || missed ? undefined : found;
}

/** True when the text calls nothing outside {@link FUNCTIONS}. */
function callsOnlyKnown({ tokens, closes }: Parsed): boolean {
  const ctes = new Set<number>();
  return tokens.every((token, at) => {
    if (!is(tokens[at + 1], "(") || !isName(token)) return true;
    if (token.kind === "word" && (KEYWORDS.has(token.text) || FUNCTIONS.has(token.text))) {
      return true;
    }
    const before = tokens[at - 1];
    // `x::varchar(10)`, `insert into t (…)`, `… as alias (…)`: no call.
    if (is(before, ":") || is(before, "as") || is(before, "into")) return true;
    // `insert into s.t (…)`.
    if (is(before, ".") && is(tokens[at - 3], "into")) return true;
    // `with name (columns) as (…)`.
    const after = (closes.get(at + 1) ?? tokens.length) + 1;
    if (is(tokens[after], "as") && is(tokens[after + 1], "(")) ctes.add(at);
    return ctes.has(at);
  });
}

/** The personal columns a qualifier covers: its table's, or every table's when unknown. */
function covered(relations: readonly Relation[], qualifier: string | undefined): Set<string> {
  const own = relations.filter((relation) => relation.alias === qualifier);
  return new Set((own.length > 0 ? own : relations).flatMap((relation) => [...relation.personal]));
}

/** True when a token in `[from, to)` can carry a personal value into the result. */
function reaches(
  { tokens, closes }: Parsed,
  relations: readonly Relation[],
  from: number,
  to: number,
): boolean {
  for (let at = from; at < to; at += 1) {
    const token = tokens[at]!;
    // A count says how many, not what.
    if (is(token, "count") && is(tokens[at + 1], "(")) {
      at = closes.get(at + 1) ?? to;
      continue;
    }
    if (!isName(token)) continue;
    // The label after `as`, the type after `::`, and a function's own name.
    if (is(tokens[at - 1], "as") || is(tokens[at - 1], ":") || is(tokens[at + 1], "(")) continue;
    const qualifier = is(tokens[at - 1], ".") ? tokens[at - 2]?.text : undefined;
    if (is(tokens[at + 1], ".")) {
      // `x.*`: the whole row.
      if (is(tokens[at + 2], "*") && covered(relations, token.text).size > 0) return true;
      continue;
    }
    if (covered(relations, qualifier).has(token.text)) return true;
    // `p.to_json` is `to_json(p)`: a name that is no column can read the whole row.
    if (
      relations.some(
        (relation) =>
          relation.alias === qualifier &&
          relation.personal.size > 0 &&
          relation.columns?.has(token.text) === false,
      )
    ) {
      return true;
    }
    // A table's name or alias alone is its whole row.
    if (
      qualifier === undefined &&
      relations.some((relation) => relation.alias === token.text && relation.personal.size > 0)
    ) {
      return true;
    }
  }
  return false;
}

/** One item of a select or `returning` list. */
type Item = { readonly star: ReadonlySet<string> } | { readonly personal: boolean };

/** The items of the list that starts at `from`, at that depth. */
function itemsOf(parsed: Parsed, relations: readonly Relation[], from: number): Item[] {
  const { tokens, depths } = parsed;
  const depth = depths[from];
  const items: Item[] = [];
  let start = from;
  for (let at = from; at <= tokens.length; at += 1) {
    const token = tokens[at];
    const top = depths[at] === depth;
    const ends =
      token === undefined ||
      depths[at]! < depth! ||
      (top && token.kind === "word" && LIST_END.has(token.text) && !notAClause(parsed, at));
    if (!ends && !(top && is(token, ","))) continue;
    const length = at - start;
    if (length === 1 && is(tokens[start], "*")) items.push({ star: covered(relations, undefined) });
    else if (length === 3 && is(tokens[start + 1], ".") && is(tokens[start + 2], "*")) {
      items.push({ star: covered(relations, tokens[start]!.text) });
    } else {
      // A trailing `as label` is not part of the value.
      const to = is(tokens[at - 2], "as") ? at - 2 : at;
      items.push({ personal: reaches(parsed, relations, start, to) });
    }
    if (ends) break;
    start = at + 1;
  }
  return items;
}

/** The result's columns against the list: by position, and by name under a `*`. */
function maskOf(items: readonly Item[]): SqlTrace {
  const stars = items.filter((item) => "star" in item);
  const first = items.findIndex((item) => "star" in item);
  const last = items.findLastIndex((item) => "star" in item);
  const names = new Set(stars.flatMap((item) => [...item.star]));
  const between = first === -1 ? [] : items.slice(first, last);
  const anyBetween = between.some((item) => "personal" in item && item.personal);
  return {
    traced: true,
    mask: (columns) =>
      columns.map((name, at) => {
        const head = first === -1 ? items.length : first;
        const tail = first === -1 ? 0 : items.length - 1 - last;
        const item =
          at < head
            ? items[at]
            : at >= columns.length - tail
              ? items[items.length - (columns.length - at)]
              : undefined;
        if (item !== undefined && "personal" in item) return item.personal;
        // Explicit items between two stars have no fixed position.
        return anyBetween || names.has(name);
      }),
  };
}

/** True when a write moves a personal value into a column: `set a = email`. */
function setMovesPersonal(parsed: Parsed, relations: readonly Relation[]): boolean {
  const { tokens, depths } = parsed;
  return tokens.some((token, at) => {
    if (!is(token, "set")) return false;
    for (let i = at + 1; i < tokens.length; i += 1) {
      const next = tokens[i]!;
      if (depths[i] === depths[at] && ["where", "returning", "from", "when"].includes(next.text)) {
        break;
      }
      // The column written stands before `=`.
      if (is(tokens[i + 1], "=") && (is(tokens[i - 1], "set") || is(tokens[i - 1], ","))) continue;
      if (reaches(parsed, relations, i, i + 1)) return true;
    }
    return false;
  });
}

/**
 * Trace the result of one statement.
 *
 * @param text - One statement
 * @param catalog - Every table of the store, by SQL name
 */
export function traceSql(text: string, catalog: ReadonlyMap<string, TracedTable>): SqlTrace {
  // Nothing in the store is personal: there is nothing to find.
  if (![...catalog.values()].some((table) => table.personal.size > 0)) return CLEAN;
  const parsed = parse(text);
  const { tokens, depths } = parsed;
  // A plan holds the text's own constants, no row.
  if (is(tokens[0], "explain")) return CLEAN;
  // `U&"…"` spells a name in escapes.
  if (tokens.some((token, at) => is(token, "u") && is(tokens[at + 1], "&"))) return UNTRACED;
  const relations = relationsOf(parsed, catalog);
  if (relations === undefined || !callsOnlyKnown(parsed)) return UNTRACED;
  // Nothing it touches is personal.
  if (relations.every((relation) => relation.personal.size === 0)) return CLEAN;

  const word = (name: string) => tokens.filter((token) => is(token, name)).length;
  if (word("union") + word("intersect") + word("except") + word("with") > 0) return UNTRACED;
  const selects = word("select");
  const head = tokens.findIndex((token) => !is(token, "("));
  const command = tokens[head]?.text;

  if (command === "table" && selects === 0) {
    return maskOf([{ star: covered(relations, undefined) }]);
  }
  if (command === "select" && selects === 1) {
    let from = head + 1;
    if (is(tokens[from], "all")) from += 1;
    if (is(tokens[from], "distinct")) {
      from += 1;
      if (is(tokens[from], "on")) from = (parsed.closes.get(from + 1) ?? from) + 1;
    }
    return maskOf(itemsOf(parsed, relations, from));
  }
  if (["insert", "update", "delete", "merge"].includes(command!) && selects === 0) {
    const returning = tokens.findIndex(
      (token, at) => depths[at] === 0 && is(token, "returning") && !is(tokens[at - 1], "."),
    );
    if (returning === -1) return CLEAN;
    const target = relations[0]!.name;
    // A value can move from another table, or from another column of this one.
    if (relations.some((relation) => relation.name !== target && relation.personal.size > 0)) {
      return UNTRACED;
    }
    if (setMovesPersonal(parsed, relations)) return UNTRACED;
    return maskOf(itemsOf(parsed, relations, returning + 1));
  }
  // `values`, a sub-query, and whatever else reached a personal table.
  return UNTRACED;
}
