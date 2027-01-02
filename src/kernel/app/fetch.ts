/**
 * `app.fetch`: readiness, client descriptor, internal RPC, and HTTP routing.
 *
 * @module
 */

import { HttpBodyRejected, parseBody } from "../../compiler/http-parse.ts";
import { encodeExecuteResult, encodeFailure } from "../../compiler/response.ts";
import {
  currentDevSurface,
  failureEnvelopeFromResponse,
  logDevRequest,
  shouldLogDevRequests,
} from "../../runtime/dev-request-log.ts";
import { GATE_PUBLIC_NAME } from "../../elements/gate/flatten.ts";
import type { JsonCodeAuth } from "../../runtime/json-code-block.ts";
import { fail } from "../errors.ts";
import { gateNamesOf } from "../pipeline.ts";
import { formatAllowHeader } from "../router.ts";
import type { InternalTrigger } from "../triggers.ts";
import type { AppState } from "./state.ts";
import { loadJsonCodeBlock, loadClientDescriptor } from "../app-load.ts";
import { bodyFailure, compileHttpBinding } from "./compile-http.ts";

/**
 * Answer one HTTP request.
 *
 * @param state - App state
 * @param request - Incoming request
 */
export async function handleFetch(state: AppState, request: Request): Promise<Response> {
  const { options, aot, adopted, flowsByName, compiled, pluginRegistry, routes, router } = state;
  const started = performance.now();
  let flowLabel: string | undefined;
  let runLabel: string | undefined;
  let cacheLabel: "hit" | "miss" | "none" | undefined;
  let authLabel: JsonCodeAuth | undefined;
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  // HEAD is GET without the body (RFC 9110 §9.3.2), unless a route declares it.
  if (method === "HEAD" && !router.match(method, url.pathname)) {
    return withoutBody(await handleFetch(state, new Request(request, { method: "GET" })));
  }

  const respond = async (response: Response): Promise<Response> => {
    if (method === "QUERY" || response.headers.get("allow")?.includes("QUERY")) {
      response.headers.set("accept-query", '"application/json"');
    }
    if (shouldLogDevRequests()) {
      const envelope = await failureEnvelopeFromResponse(response);
      logDevRequest({
        surface: currentDevSurface(),
        method,
        path: url.pathname,
        flow: flowLabel,
        runId: runLabel,
        status: response.status,
        ms: Math.round(performance.now() - started),
        detail: envelope.detail,
        errorCode: envelope.code,
      });
    }
    const jcb = loadJsonCodeBlock();
    return jcb.asBrowserJsonCodeBlock(
      request,
      response,
      options.name,
      jcb.httpNavGroups(adopted, request),
      performance.now() - started,
      cacheLabel ?? "none",
      authLabel ?? { kind: "none" },
    );
  };

  // Kernel readiness — distinct from app-authored GET /health (liveness).
  if (method === "GET" && url.pathname === "/_/ready") {
    if (state.readyState === "ready") {
      return respond(
        new Response(JSON.stringify({ ready: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return respond(
      new Response(JSON.stringify({ ready: false, reason: state.readyState }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  if (method === "GET" && url.pathname === "/_oke/client.json") {
    const descriptor = loadClientDescriptor().buildClientDescriptor(routes, flowsByName);
    return respond(
      new Response(JSON.stringify(descriptor), {
        headers: { "content-type": "application/json" },
      }),
    );
  }

  if (method === "POST" && url.pathname.startsWith("/_oke/")) {
    const rest = url.pathname.slice("/_oke/".length);
    const parts = rest.split("/").filter((p) => p.length > 0);
    if (parts.length >= 2) {
      const [unit, ...flowParts] = parts;
      const flowName = flowParts.join("/");
      const target = flowsByName.get(`${unit}.${flowName}`) ?? flowsByName.get(flowName);
      if (!target) {
        return respond(new Response("Not Found", { status: 404 }));
      }
      flowLabel = target.name;
      let internalInput: unknown;
      try {
        internalInput = await parseBody(request, {
          maxBytes: options.maxRequestBodySize,
          jsonContentType: "required",
        });
      } catch (err) {
        if (err instanceof HttpBodyRejected) {
          return respond(encodeFailure(bodyFailure(err, request)));
        }
        throw err;
      }
      const internalResult = await state.execute(
        target,
        internalInput,
        { kind: "internal" } satisfies InternalTrigger,
        { request },
      );
      runLabel = internalResult.runId;
      cacheLabel = internalResult.cache;
      authLabel = loadJsonCodeBlock().jsonCodeAuthFrom({
        userId: internalResult.fx.auth.userId,
        apiKeyId: internalResult.fx.auth.apiKeyId,
        operatorId: internalResult.fx.operator.id,
      });
      return respond(await encodeExecuteResult(internalResult));
    }
  }

  const matched = router.match(method, url.pathname);
  if (!matched) {
    // Plugin edge handlers answer requests no flow owns (e.g. CORS
    // preflight for a path bound to another method) — first Response wins.
    for (const handle of pluginRegistry.edgeHandlers()) {
      const edgeResponse = await handle(request, { method, path: url.pathname });
      if (edgeResponse !== undefined) return respond(edgeResponse);
    }
    const allowed = router.allowedMethods(url.pathname);
    if (allowed.length > 0) {
      if (allowed.includes("GET") && !allowed.includes("HEAD")) allowed.push("HEAD");
      return respond(
        new Response("Method Not Allowed", {
          status: 405,
          headers: { allow: formatAllowHeader(allowed) },
        }),
      );
    }
    return respond(new Response("Not Found", { status: 404 }));
  }
  const { value: binding, params } = matched;
  flowLabel = binding.flow.name;

  if (method === "QUERY") {
    const ct = request.headers.get("content-type");
    if (!ct) {
      return respond(encodeFailure(fail("InvalidQuery", { reason: "missing_content_type" })));
    }
    if ((ct.split(";")[0] ?? "").trim().toLowerCase() !== "application/json") {
      return respond(
        Response.json(
          { data: null, error: fail("UnsupportedMediaType", { contentType: ct }).error },
          { status: 415 },
        ),
      );
    }
    let text: string;
    try {
      text = await request.text();
      if (text.length === 0) throw 0;
      JSON.parse(text);
    } catch {
      return respond(encodeFailure(fail("InvalidQuery", { reason: "inconsistent_content" })));
    }
    request = new Request(request, { method: "QUERY", body: text });
  }

  let route = compiled.get(binding);
  if (!route && binding.trigger.kind === "http") {
    route = compileHttpBinding(binding, aot, options.maxRequestBodySize);
    compiled.set(binding, route);
  }

  let input: unknown;
  let validated = false;

  if (route) {
    const parsed = await route.parseValidate(request, params);
    if (!parsed.ok) {
      return respond(encodeFailure(parsed.failure));
    }
    input = parsed.input;
    validated = true;
  } else {
    // Non-compiled path (should not happen for HTTP bindings)
    input = undefined;
  }

  const result = await state.execute(binding.flow, input, binding.trigger, {
    request,
    params,
    validated,
  });
  runLabel = result.runId;
  cacheLabel = result.cache;
  authLabel = loadJsonCodeBlock().jsonCodeAuthFrom({
    userId: result.fx.auth.userId,
    apiKeyId: result.fx.auth.apiKeyId,
    operatorId: result.fx.operator.id,
    publicGate: gateNamesOf(binding.trigger).includes(GATE_PUBLIC_NAME),
  });

  return respond(await encodeExecuteResult(result));
}

/**
 * The same status and headers with no body. A body that ends is counted for
 * `Content-Length`; an event stream never ends, so it is cancelled unread.
 *
 * @param response - The GET response
 */
async function withoutBody(response: Response): Promise<Response> {
  const { body, headers, status } = response;
  if (body && headers.get("content-type")?.startsWith("text/event-stream")) {
    await body.cancel();
  } else if (body) {
    let length = 0;
    for await (const chunk of body) length += chunk.byteLength;
    headers.set("content-length", String(length));
  }
  return new Response(null, { status, headers });
}
