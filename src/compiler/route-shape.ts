/**
 * Path keys of a route: the check shared by `oke build` and boot.
 *
 * A route that names a key in its path (`PATCH /tasks/:id`) gets the path
 * params merged into its input. OKModel's route shapes (`key`, `updateBy`,
 * `insertIn`, `scope` of `validators(app)`) read those params by name, coerce
 * them from text and return column names; each lists what it reads as `path`,
 * a frozen list of `{ param, column }`. The route and the shape have to agree:
 *
 * - every `:param` of the path is read by the shape, and
 * - every param the shape reads is in the path.
 *
 * A body shape (`insert`, `update`, `filters`) has no `path`, so a route that
 * carries a `:param` with one of them is refused too: it would answer
 * `unknown_key` on every request.
 */

/** One path field of a route shape, as OKModel lists it. */
export interface RoutePathField {
  readonly param: string;
  readonly column: string;
}

/** What a contract's `in` says about the path. */
export type RouteShapeKind =
  /** `key`, `updateBy`, `insertIn` or `scope`: carries `path`. */
  | { readonly kind: "route"; readonly path: readonly RoutePathField[] }
  /** `insert`, `update`, `filters`: OKModel's body shapes, which read no path. */
  | { readonly kind: "body" };

/**
 * Whether a contract is an OKModel route shape or body shape.
 *
 * @param schema - A flow's `in`
 * @returns `undefined` for any other contract (Zod, Valibot, a plain object)
 */
export function routeShapeOf(schema: unknown): RouteShapeKind | undefined {
  if ((typeof schema !== "object" && typeof schema !== "function") || schema === null) {
    return undefined;
  }
  const standard = (schema as { "~standard"?: { vendor?: unknown } })["~standard"];
  if (typeof standard !== "object" || standard === null || standard.vendor !== "okmodel") {
    return undefined;
  }
  const path = (schema as { path?: unknown }).path;
  if (path === undefined) return { kind: "body" };
  if (
    !Array.isArray(path) ||
    !path.every(
      (field) =>
        typeof field === "object" &&
        field !== null &&
        typeof (field as RoutePathField).param === "string" &&
        typeof (field as RoutePathField).column === "string",
    )
  ) {
    return undefined;
  }
  return { kind: "route", path: path as readonly RoutePathField[] };
}

/** `:name` tokens of a path template. */
export function pathParams(path: string): string[] {
  const names: string[] = [];
  for (const segment of path.split("/")) {
    if (segment.startsWith(":") && segment.length > 1) names.push(segment.slice(1));
  }
  return names;
}

const snake = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** A column to suggest for a param: `id` for a plain key, the snake-case name for a parent key. */
function suggestedColumn(param: string, form: string | undefined): string {
  if (param === "id") return "id";
  return form === "insertIn" || form === "scope" ? snake(param) : "id";
}

/** Where a failed check happened, for the message. */
export interface RouteShapeSite {
  readonly method: string;
  readonly path: string;
  /** Source of the table the shape comes from (`shapes.tasks`), when known. */
  readonly table?: string;
  /** `key`, `updateBy`, `insertIn` or `scope`, when known. */
  readonly form?: string;
}

/**
 * Check a route's path against the path fields its `in` shape reads.
 *
 * @param site - Method, path and, when known, the shape's source
 * @param shape - What the route's `in` is
 * @returns The message of the first problem, or `undefined` when they agree
 */
export function checkRoutePath(site: RouteShapeSite, shape: RouteShapeKind): string | undefined {
  const params = pathParams(site.path);
  const where = `Route ${site.method.toUpperCase()} ${site.path}`;
  const table = site.table ?? "shapes.<table>";
  if (shape.kind === "body") {
    if (params.length === 0) return undefined;
    const param = params[0]!;
    const form = params.length === 1 && param === "id" ? "updateBy" : "key";
    const map = param === "id" ? "" : `{ ${param}: "${suggestedColumn(param, form)}" }`;
    return (
      `OKE1903: ${where} has :${params.join(", :")} in its path, but its \`in\` is a body shape ` +
      `that reads nothing from the path. Use a route shape: ${table}.${form}(${map}) ` +
      `(or ${table}.insertIn(…) / ${table}.scope(…) for a parent key).`
    );
  }
  const read = new Set(shape.path.map((field) => field.param));
  const missing = params.filter((param) => !read.has(param));
  if (missing.length > 0) {
    const map = `{ ${missing.map((p) => `${p}: "${suggestedColumn(p, site.form)}"`).join(", ")} }`;
    return (
      `OKE1903: ${where} has :${missing.join(", :")} in its path, but its \`in\` shape does not read ` +
      `${missing.length === 1 ? "it" : "them"}. Map ${missing.length === 1 ? "it" : "them"} to a column: ` +
      `use ${table}.${site.form ?? "updateBy"}(${map}).`
    );
  }
  const inPath = new Set(params);
  const extra = shape.path.filter((field) => !inPath.has(field.param));
  if (extra.length > 0) {
    return (
      `OKE1903: ${where} has no :${extra.map((f) => f.param).join(", :")} in its path, but its \`in\` shape reads ` +
      `${extra.length === 1 ? "it" : "them"} from the path. ` +
      `Add ${extra.map((f) => `:${f.param}`).join(", ")} to the path, or rename the param in the shape's map.`
    );
  }
  return undefined;
}
