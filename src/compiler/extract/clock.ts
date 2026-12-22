/**
 * Clock helper options and cron expressions read from the AST.
 *
 * @module
 */

import { buildCronExpression, type CronField } from "../../elements/clock/cron-fields.ts";
import type { Clock } from "../../manifest/types.ts";
import { stringArg, type AstNode, type CallExpression, type Literal } from "../effects-infer.ts";
import {
  boolProp,
  stringProp,
  stringArrayProp,
  enclosingConstName,
  objectProp,
  numberProp,
  objectArg,
  isInterpolatedTemplate,
} from "./ast.ts";
import type { ProjectScope } from "./types.ts";

export const CLOCK_HELPER_PROPS = new Set([
  "every",
  "cron",
  "daily",
  "hourly",
  "weekly",
  "monthly",
  "perTenant",
]);

export const SIGNAL_HELPER_PROPS = new Set(["once", "broadcast", "live"]);

/** Shared helper options (`timezone` is runtime-only — Manifest Clock has no zone field). */
export function clockHelperOptsFromAst(opts: AstNode | undefined): {
  readonly overridable?: boolean;
  readonly description?: string;
  readonly perTenant?: boolean;
  readonly grants?: string[];
} {
  return {
    ...(boolProp(opts, "overridable") !== undefined
      ? { overridable: boolProp(opts, "overridable") }
      : {}),
    ...(stringProp(opts, "description") ? { description: stringProp(opts, "description") } : {}),
    ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
    ...(stringArrayProp(opts, "grants") !== undefined
      ? { grants: stringArrayProp(opts, "grants") }
      : {}),
  };
}

/**
 * Record a clock into the extract scope + binding map.
 *
 * @param scope - Project scope
 * @param program - AST program
 * @param call - Declaration call
 * @param name - Clock name
 * @param entry - Partial Manifest clock
 */
export function recordClockDecl(
  scope: ProjectScope,
  program: AstNode,
  call: CallExpression,
  name: string,
  entry: Clock,
): void {
  scope.clocks[name] = entry;
  const bindingName = enclosingConstName(call, program);
  if (bindingName) {
    scope.bindings.set(bindingName, {
      kind: "clock",
      ref: name,
    });
  }
}

/**
 * Read a structured cron field from an AST node (literal or array of literals).
 *
 * @param node - Property value
 */
function cronFieldFromAst(node: AstNode | undefined): CronField | undefined {
  if (!node) return undefined;
  if (node.type === "Literal") {
    const v = (node as Literal).value;
    if (typeof v === "number" || typeof v === "string") return v;
    return undefined;
  }
  if (node.type === "ArrayExpression") {
    const els = (node as AstNode & { elements?: AstNode[] }).elements ?? [];
    const out: Array<number | string> = [];
    for (const el of els) {
      if (!el || el.type !== "Literal") return undefined;
      const v = (el as Literal).value;
      if (typeof v !== "number" && typeof v !== "string") return undefined;
      out.push(v);
    }
    return out;
  }
  return undefined;
}

/**
 * Build a cron expression from a structured fields object literal.
 *
 * @param obj - ObjectExpression with CronFields keys
 */
export function cronExpressionFromFieldsAst(obj: AstNode): string | undefined {
  const fields: {
    minute?: CronField;
    hour?: CronField;
    dayOfMonth?: CronField;
    month?: CronField;
    dayOfWeek?: CronField;
    at?: string;
  } = {};
  const minute = cronFieldFromAst(objectProp(obj, "minute"));
  const hour = cronFieldFromAst(objectProp(obj, "hour"));
  const dayOfMonth = cronFieldFromAst(objectProp(obj, "dayOfMonth"));
  const month = cronFieldFromAst(objectProp(obj, "month"));
  const dayOfWeek = cronFieldFromAst(objectProp(obj, "dayOfWeek"));
  const at = stringProp(obj, "at");
  if (minute !== undefined) fields.minute = minute;
  if (hour !== undefined) fields.hour = hour;
  if (dayOfMonth !== undefined) fields.dayOfMonth = dayOfMonth;
  if (month !== undefined) fields.month = month;
  if (dayOfWeek !== undefined) fields.dayOfWeek = dayOfWeek;
  if (at !== undefined) fields.at = at;
  try {
    return buildCronExpression(fields);
  } catch {
    return undefined;
  }
}

/**
 * Compile a preset helper (`daily` / `hourly` / `weekly` / `monthly`) to cron.
 *
 * @param prop - Helper name
 * @param opts - Options object literal
 */
export function cronFromPresetHelper(
  prop: "daily" | "hourly" | "weekly" | "monthly",
  opts: AstNode | undefined,
): string | undefined {
  try {
    if (prop === "daily") {
      return buildCronExpression({ at: stringProp(opts, "at") ?? "00:00" });
    }
    if (prop === "hourly") {
      const minute = numberProp(opts, "minute") ?? 0;
      return buildCronExpression({ minute });
    }
    if (prop === "weekly") {
      const on = cronFieldFromAst(objectProp(opts, "on"));
      if (on === undefined) return undefined;
      return buildCronExpression({
        at: stringProp(opts, "at") ?? "00:00",
        dayOfWeek: on,
      });
    }
    const on = cronFieldFromAst(objectProp(opts, "on"));
    if (on === undefined) return undefined;
    return buildCronExpression({
      at: stringProp(opts, "at") ?? "00:00",
      dayOfMonth: on,
    });
  } catch {
    return undefined;
  }
}

/**
 * `flow("name", { do })` / `call("name", { do })` options live in arg1;
 * `flow({ do })` in arg0.
 *
 * @param flowCall - `flow(...)` / `call(...)` AST node
 */
export function flowOptionsArg(flowCall: CallExpression): AstNode | undefined {
  const named = objectArg(flowCall.arguments[1]);
  if (named) return named;
  if (stringArg(flowCall.arguments[0]) !== undefined) return undefined;
  if (isInterpolatedTemplate(flowCall.arguments[0])) return undefined;
  return objectArg(flowCall.arguments[0]);
}
