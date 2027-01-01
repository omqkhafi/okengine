/**
 * Which cells of a SQL box result come from a personal column.
 *
 * `readSql()` and `writeSql()` return the driver's text and no column origin, so the
 * origin is read off the statement. Only one plain shape is traced: one `SELECT` (or
 * `TABLE`, or the `RETURNING` of one write) over tables the schema declares, with
 * functions known to return only what they are given. An item of the list is clear only
 * when every name in it is known, and the items must account for the result's columns
 * one for one. Anything else that can reach a personal column is not traced, and the
 * caller masks every cell.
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
      /**
       * Which of the result's columns to mask, by position. `undefined` when the list
       * does not account for them, so the text is not traced after all.
       */
      readonly mask: (columns: readonly string[]) => readonly boolean[] | undefined;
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
    "offset on order outer overriding returning right set union using values when where window with"
  ).split(" "),
);

/** Words of an expression that name no column, alias or function. */
const VALUE_WORDS = new Set(
  (
    "all and any array as asc asymmetric at between both by case cast collate current " +
    "current_catalog current_date current_role current_schema current_time current_timestamp " +
    "current_user default desc distinct else end escape exclude exists false filter first " +
    "following for from group ilike in interval is isnull last leading like localtime " +
    "localtimestamp not notnull null nulls on or order others over overlaps overlay partition " +
    "placing preceding range row rows select session_user similar some symmetric then ties time " +
    "timestamp to trailing true unbounded unknown user when where within zone"
  ).split(" "),
);

/** Those of {@link VALUE_WORDS} that are a whole value, so a label can follow one. */
const VALUE_ENDS = new Set(
  (
    "current_catalog current_date current_role current_schema current_time current_timestamp " +
    "current_user end false localtime localtimestamp null session_user true user"
  ).split(" "),
);

/** Words a type name goes on with: `double precision`, `character varying`. */
const TYPE_WORDS = new Set("precision time varying without zone".split(" "));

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
/** A word after `as` or a dot is a label or a column, even a reserved one: `id as from`. */
const isLabel = ({ tokens }: Parsed, at: number): boolean =>
  is(tokens[at - 1], "as") || is(tokens[at - 1], ".");
/** True at the name after `::`. */
const afterCast = ({ tokens }: Parsed, at: number): boolean =>
  is(tokens[at - 1], ":") && is(tokens[at - 2], ":");

/** One table reference of the text. */
interface Relation {
  /** The name it is referred to by. */
  readonly alias: string;
  readonly name: string;
  /** Schema of a declared table. */
  readonly space?: string;
  /** Absent for a catalog and a CTE, whose columns are not declared. */
  readonly columns?: ReadonlySet<string>;
  /** How many columns a `*` gives, known for a declared table only. */
  readonly width?: number;
  readonly personal: ReadonlySet<string>;
}

interface Parsed {
  readonly tokens: readonly SqlToken[];
  readonly depths: readonly number[];
  /** Index of the `)` of each `(`, and of the `]` of each `[`. */
  readonly closes: ReadonlyMap<number, number>;
}

function parse(text: string): Parsed {
  // The `;` that ends the one statement says nothing.
  const tokens = sqlTokens(text).filter((token) => !is(token, ";"));
  const depths: number[] = [];
  const closes = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach((token, at) => {
    if (is(token, ")") || is(token, "]")) {
      const from = open.pop();
      if (from !== undefined) closes.set(from, at);
    }
    depths.push(open.length);
    if (is(token, "(") || is(token, "[")) open.push(at);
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
 * The alias of a function, a `values` or a join in parentheses that ends before `at`, and
 * the columns it names: its column list, else the alias itself.
 */
function aliasAfter(
  { tokens, closes }: Parsed,
  from: number,
): { readonly alias?: string; readonly columns: ReadonlySet<string>; readonly end: number } {
  let at = from;
  if (is(tokens[at], "as")) at += 1;
  const word = tokens[at];
  if (!isName(word) || (word.kind === "word" && NOT_ALIAS.has(word.text))) {
    return { columns: new Set(), end: at };
  }
  at += 1;
  if (!is(tokens[at], "(")) return { alias: word.text, columns: new Set([word.text]), end: at };
  const close = closes.get(at) ?? tokens.length;
  const columns = new Set(
    tokens
      .slice(at + 1, close)
      .filter(isName)
      .map((token) => token.text),
  );
  return { alias: word.text, columns, end: close + 1 };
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

  /** True when nothing in `[from, to)` reads a column. */
  const constants = (from: number, to: number) => judge(parsed, [], from, to) === "clear";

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
        const close = closes.get(at) ?? tokens.length;
        const query = is(inner, "select") || is(inner, "with");
        const rows = is(inner, "values");
        if (!query && !rows) read(at + 1, list);
        // `values` can read the tables before it: only constants are followed.
        if (rows && !constants(at + 2, close)) unknown = true;
        const { alias, columns, end } = aliasAfter(parsed, close + 1);
        // A join's alias names its whole row, whatever is in it.
        if (alias !== undefined && rows) {
          found.push({ alias, name: alias, columns, personal: new Set() });
        } else if (alias !== undefined && !query) unknown = true;
        at = end;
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
      if (list && is(tokens[at], "(")) {
        // A function in `from`. It is followed when it is given constants alone.
        const close = closes.get(at) ?? tokens.length;
        if (!constants(at + 1, close)) unknown = true;
        const after = aliasAfter(parsed, close + 1);
        const alias = after.alias ?? name;
        found.push({ alias, name, columns: after.columns, personal: new Set() });
        at = after.end;
        if (!is(tokens[at], ",")) return;
        at += 1;
        continue;
      }
      let alias = name;
      if (is(tokens[at], "as")) at += 1;
      const word = tokens[at];
      if (isName(word) && !(word.kind === "word" && NOT_ALIAS.has(word.text))) {
        alias = word.text;
        at += 1;
      }
      const table = catalog.get(name);
      // `from people as p (a, b)` renames the columns: a name says nothing any more.
      if (list && is(tokens[at], "(")) unknown = true;
      if (space === "information_schema" || (space === "pg_catalog" && CATALOGS.has(name))) {
        found.push({ alias, name, personal: new Set() });
      } else if (space === undefined && CATALOGS.has(name) && table === undefined) {
        found.push({ alias, name, personal: new Set() });
      } else if (space === undefined && ctes.has(name)) {
        found.push({ alias, name, personal: new Set() });
      } else if (
        table !== undefined &&
        (space === undefined || space === (table.schema ?? "public"))
      ) {
        const { columns, personal } = table;
        const own = table.schema ?? "public";
        found.push({ alias, name, space: own, columns, width: columns.size, personal });
      } else unknown = true;
      if (!list || !is(tokens[at], ",")) return;
      at += 1;
    }
  };

  tokens.forEach((token, at) => {
    if (token.kind !== "word" || isLabel(parsed, at)) return;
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
    const before = tokens[at - 1];
    const listed = token.kind === "word" && (KEYWORDS.has(token.text) || FUNCTIONS.has(token.text));
    if (listed && !is(before, ".")) return true;
    // `x::varchar(10)`, `insert into t (…)`, `… as alias (…)`, `f(…) alias (…)`: no call.
    if (is(before, ":") || is(before, "as") || is(before, "into") || is(before, ")")) return true;
    // `insert into s.t (…)`; any other schema's function is not the listed one.
    if (is(before, ".")) return is(tokens[at - 3], "into") || tokens[at - 2]?.text === "pg_catalog";
    // `with name (columns) as (…)`.
    const after = (closes.get(at + 1) ?? tokens.length) + 1;
    if (is(tokens[after], "as") && is(tokens[after + 1], "(")) ctes.add(at);
    return ctes.has(at);
  });
}

/** What an expression can carry into the result. */
type Verdict = "clear" | "personal" | "unknown";

/** True when the name at `at` can be a label with no `as`: `email e`. */
function labels(parsed: Parsed, relations: readonly Relation[], at: number): boolean {
  const { tokens } = parsed;
  const before = tokens[at - 1];
  if (is(before, ")") || is(before, "]")) return true;
  if (before?.kind === "string" || before?.kind === "number" || before?.kind === "ident") {
    return true;
  }
  if (before?.kind !== "word") return false;
  // `a.b e`, `a::text e` and `a::double precision e`.
  if (is(tokens[at - 2], ".")) return true;
  let type = at - 1;
  while (TYPE_WORDS.has(tokens[type]!.text) && tokens[type - 1]?.kind === "word") type -= 1;
  if (afterCast(parsed, type)) return true;
  if (VALUE_ENDS.has(before.text)) return true;
  return !VALUE_WORDS.has(before.text) && relations.some((r) => r.columns?.has(before.text));
}

/** What `name`, `alias.name` or `schema.table.name` is; `star` when `.*` follows. */
function resolve(
  relations: readonly Relation[],
  chain: readonly string[],
  star: boolean,
): Verdict | undefined {
  let names = chain;
  const [first, second] = chain;
  if (relations.some((r) => r.name === second && r.alias === second && r.space === first)) {
    if (star || chain.length === 3) names = chain.slice(1);
  }
  const [qualifier, member] = names;
  if (star) {
    const own = relations.filter((relation) => relation.alias === qualifier);
    if (names.length !== 1 || own.length === 0) return "unknown";
    return own.some((relation) => relation.personal.size > 0) ? "personal" : "clear";
  }
  if (names.length === 1) {
    if (relations.some((r) => r.personal.has(qualifier!))) return "personal";
    // A table's name or alias alone is its whole row.
    const row = relations.filter((relation) => relation.alias === qualifier);
    if (row.some((relation) => relation.personal.size > 0)) return "personal";
    if (row.length > 0 || relations.some((r) => r.columns?.has(qualifier!))) return "clear";
    return undefined;
  }
  const own = relations.filter((relation) => relation.alias === qualifier);
  if (names.length !== 2 || own.length === 0) return "unknown";
  if (own.some((relation) => relation.personal.has(member!))) return "personal";
  if (own.every((relation) => relation.columns?.has(member!) !== false)) return "clear";
  // `p.to_json` is `to_json(p)`: a name that is no column can read the whole row.
  if (!FUNCTIONS.has(member!)) return "unknown";
  return own.some((relation) => relation.personal.size > 0) ? "personal" : "clear";
}

/**
 * Judge the tokens in `[from, to)`: `clear` only when every name there is a column that
 * is not personal, a function, a word of the language, a type or a label.
 *
 * @param skip - Positions that are written to or are the item's label, not read
 */
function judge(
  parsed: Parsed,
  relations: readonly Relation[],
  from: number,
  to: number,
  skip?: (at: number) => boolean,
): Verdict {
  const { tokens, closes } = parsed;
  let verdict: Verdict = "clear";
  /** Index of the last token of the dotted name that starts at `at`. */
  const chainEnd = (at: number): number => {
    let end = at;
    while (is(tokens[end + 1], ".") && isName(tokens[end + 2])) end += 2;
    return end;
  };
  for (let at = from; at < to; at += 1) {
    const token = tokens[at]!;
    // A count says how many, not what.
    if (is(token, "count") && is(tokens[at + 1], "(") && !is(tokens[at - 1], ".")) {
      at = closes.get(at + 1) ?? to;
      continue;
    }
    if (!isName(token) || skip?.(at) === true) continue;
    // The label after `as`, the type after `::`, and the collation after `collate`.
    const collate = is(token, "collate");
    if (collate || is(tokens[at - 1], "as") || afterCast(parsed, at)) {
      at = chainEnd(collate ? at + 1 : at);
      while (tokens[at + 1]?.kind === "word" && TYPE_WORDS.has(tokens[at + 1]!.text)) at += 1;
      continue;
    }
    const end = chainEnd(at);
    const star = is(tokens[end + 1], ".") && is(tokens[end + 2], "*");
    // A function's own name: {@link callsOnlyKnown} judged it.
    if (!star && is(tokens[end + 1], "(")) {
      at = end;
      continue;
    }
    const chain = tokens.slice(at, end + 1).flatMap((t) => (isName(t) ? [t.text] : []));
    let found: Verdict | undefined;
    if (is(tokens[at - 1], ".")) {
      // A field of what stands before it, which is judged on its own.
      const name = chain[0]!;
      if (chain.length !== 1) found = "unknown";
      else if (relations.some((r) => r.personal.has(name))) found = "personal";
      else if (FUNCTIONS.has(name) || relations.some((r) => r.columns?.has(name))) found = "clear";
    } else found = resolve(relations, chain, star);
    if (
      found === undefined &&
      token.kind === "word" &&
      // A word of the language, a typed literal (`date '…'`) or the field of `extract()`.
      (VALUE_WORDS.has(token.text) ||
        tokens[at + 1]?.kind === "string" ||
        (is(tokens[at - 1], "(") && is(tokens[at - 2], "extract")))
    ) {
      found = "clear";
    }
    if (found === undefined || found === "unknown") return "unknown";
    if (found === "personal") verdict = "personal";
    at = star ? end + 2 : end;
  }
  return verdict;
}

/** One item of a select or `returning` list: every column of `*`, or one column. */
type Item = { readonly star: string | undefined } | { readonly personal: boolean };

/** The items of the list that starts at `from`; `undefined` when one cannot be judged. */
function itemsOf(parsed: Parsed, relations: readonly Relation[], from: number): Item[] | undefined {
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
      (top &&
        token.kind === "word" &&
        LIST_END.has(token.text) &&
        !isLabel(parsed, at) &&
        !notAClause(parsed, at));
    if (!ends && !(top && is(token, ","))) continue;
    const length = at - start;
    const star = length > 0 && is(tokens[at - 1], "*");
    if (length === 1 && star) items.push({ star: undefined });
    else if (length === 3 && star && is(tokens[at - 2], ".")) {
      items.push({ star: tokens[start]!.text });
    } else if (star && is(tokens[at - 2], ".")) {
      // `(t).*` and `s.t.*`: one item, several columns.
      return undefined;
    } else {
      const last = at - 1;
      const label =
        length > 1 && depths[last] === depth && labels(parsed, relations, last) ? last : -1;
      const verdict = judge(parsed, relations, start, at, (i) => i === label);
      if (verdict === "unknown") return undefined;
      items.push({ personal: verdict === "personal" });
    }
    if (ends) break;
    start = at + 1;
  }
  return items;
}

/**
 * The result's columns against the list, by position; under a `*`, by name. The two must
 * agree in number, so a text read wrongly masks too much and never too little.
 */
function maskOf(items: readonly Item[] | undefined, relations: readonly Relation[]): SqlTrace {
  if (items === undefined) return UNTRACED;
  const parts: { readonly width: number; readonly masks: (name: string) => boolean }[] = [];
  for (const item of items) {
    if (!("star" in item)) {
      parts.push({ width: 1, masks: () => item.personal });
      continue;
    }
    const own = relations.filter((r) => item.star === undefined || r.alias === item.star);
    if (own.length === 0 || own.some((relation) => relation.width === undefined)) return UNTRACED;
    const personal = new Set(own.flatMap((relation) => [...relation.personal]));
    const width = own.reduce((sum, relation) => sum + relation.width!, 0);
    parts.push({ width, masks: (name) => personal.has(name) });
  }
  const total = parts.reduce((sum, part) => sum + part.width, 0);
  return {
    traced: true,
    mask: (columns) => {
      // A write with no rows to return has no columns either.
      if (columns.length !== total) return undefined;
      let at = 0;
      return parts.flatMap((part) => columns.slice(at, (at += part.width)).map(part.masks));
    },
  };
}

/** True unless every value a write puts in a column is known not to be personal. */
function setMovesPersonal(parsed: Parsed, relations: readonly Relation[]): boolean {
  const { tokens, depths } = parsed;
  return tokens.some((token, at) => {
    if (!is(token, "set") || isLabel(parsed, at)) return false;
    let end = at + 1;
    for (; end < tokens.length; end += 1) {
      const next = tokens[end]!;
      if (depths[end] !== depths[at] || next.kind !== "word" || isLabel(parsed, end)) continue;
      if (["where", "returning", "from", "when"].includes(next.text)) break;
    }
    // The column written stands before `=`.
    const written = (i: number) =>
      is(tokens[i + 1], "=") && (is(tokens[i - 1], "set") || is(tokens[i - 1], ","));
    return judge(parsed, relations, at + 1, end, written) !== "clear";
  });
}

/** True when a `merge … insert` takes a value that is not known not to be personal. */
function insertMovesPersonal(parsed: Parsed, relations: readonly Relation[]): boolean {
  const { tokens, closes } = parsed;
  return tokens.some(
    (token, at) =>
      is(token, "values") &&
      is(tokens[at + 1], "(") &&
      judge(parsed, relations, at + 2, closes.get(at + 1) ?? tokens.length) !== "clear",
  );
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
    return maskOf([{ star: undefined }], relations);
  }
  if (command === "select" && selects === 1) {
    let from = head + 1;
    if (is(tokens[from], "all")) from += 1;
    if (is(tokens[from], "distinct")) {
      from += 1;
      if (is(tokens[from], "on")) from = (parsed.closes.get(from + 1) ?? from) + 1;
    }
    return maskOf(itemsOf(parsed, relations, from), relations);
  }
  if (["insert", "update", "delete", "merge"].includes(command!) && selects === 0) {
    const returning = tokens.findIndex(
      (token, at) => depths[at] === 0 && is(token, "returning") && !isLabel(parsed, at),
    );
    if (returning === -1) return CLEAN;
    const target = relations[0]!;
    // A value can move from another table, or from another column of this one.
    if (relations.some((r) => r.name !== target.name && r.personal.size > 0)) {
      return UNTRACED;
    }
    // `insert into t (b, a) table t` moves a column with no list to judge.
    if (word("table") > 0) return UNTRACED;
    // `excluded` is the row an insert proposed: the target's own columns.
    const written = [...relations, { ...target, alias: "excluded" }];
    if (setMovesPersonal(parsed, written)) return UNTRACED;
    if (command === "merge" && insertMovesPersonal(parsed, relations)) return UNTRACED;
    return maskOf(itemsOf(parsed, relations, returning + 1), relations);
  }
  // `values`, a sub-query, and whatever else reached a personal table.
  return UNTRACED;
}
