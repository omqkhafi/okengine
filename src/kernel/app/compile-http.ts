/**
 * HTTP binding compilation and body-rejection envelopes.
 *
 * @module
 */

import { compileRoute } from "../../compiler/dynamic.ts";
import { HttpBodyRejected, type ParseBodyOptions } from "../../compiler/http-parse.ts";
import type { CompiledRoute } from "../../compiler/aot.ts";
import { fail } from "../errors.ts";
import type { Binding } from "../on.ts";
import type { HttpTrigger } from "../triggers.ts";

function httpBodyOptions(trigger: HttpTrigger, maxRequestBodySize?: number): ParseBodyOptions {
  const contract = trigger.contract as
    | { readonly maxBodySize?: number; readonly jsonContentType?: "required" | "any" }
    | undefined;
  return {
    maxBytes: contract?.maxBodySize ?? maxRequestBodySize,
    ...(contract?.jsonContentType ? { jsonContentType: contract.jsonContentType } : {}),
  };
}

export function bodyFailure(err: HttpBodyRejected, request: Request): ReturnType<typeof fail> {
  if (err.code === "InvalidQuery") {
    return fail("InvalidQuery", { reason: err.reason ?? "malformed_body" });
  }
  if (err.code === "UnsupportedMediaType") {
    return fail("UnsupportedMediaType", { contentType: request.headers.get("content-type") ?? "" });
  }
  return fail("PayloadTooLarge", {});
}

export function compileHttpBinding(
  binding: Binding,
  aot: boolean,
  maxRequestBodySize?: number,
): CompiledRoute {
  const trigger = binding.trigger as HttpTrigger;
  const hookFns: Array<(...args: never[]) => unknown> = [];
  for (const list of Object.values(binding.flow.hooks)) {
    if (!list) continue;
    for (const fn of list) {
      hookFns.push(fn as (...args: never[]) => unknown);
    }
  }
  return compileRoute(
    {
      method: trigger.method,
      path: trigger.path,
      handler: binding.flow.do as (...args: never[]) => unknown,
      hooks: hookFns,
      schema: binding.flow.in,
      body: httpBodyOptions(trigger, maxRequestBodySize),
    },
    aot,
  );
}
