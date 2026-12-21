/**
 * Principal — who is doing this work. The identity part.
 *
 * Four parts, one direction, each replaceable:
 *
 * ```text
 * authentication → identity → authorization → context
 * (Gate, keys,     (this      (principal-     (principal-
 *  OAuth, SSO)      file)      authorize.ts)   context.ts)
 * ```
 *
 * Authentication stays where it was (`verifyBearer` and the Console session):
 * it yields a `ResolvedPrincipal`. This file turns what authentication
 * produced into one typed {@link Principal} per piece of work, in one place
 * per surface. It reads nothing else and imports no runtime code.
 */

import type { SignalOrigin } from "../drivers/signal-types.ts";

/** What kind of actor the work runs as. */
export type PrincipalKind = "user" | "service" | "system" | "operator";

/** Where the work came in. */
export type PrincipalSurface = "http" | "console" | "worker" | "clock" | "mcp";

/** The one identity every piece of work runs as. */
export interface Principal {
  /** `user-1`, `service:<key id>`, an operator id, or `system:<handler>`. */
  readonly id: string;
  readonly kind: PrincipalKind;
  /** Tenant the work runs in, or `null`. */
  readonly tenant: string | null;
  /** Scopes it holds. A worker or Clock job holds exactly its declared grants. */
  readonly scopes: readonly string[];
  readonly surface: PrincipalSurface;
  /**
   * Who stands behind the work: the operator when an operator acts as someone
   * else (Console invoke-as), or the creator of an API key. It never lends
   * scopes; the scopes are the principal's own.
   */
  readonly actor?: string;
  /** Correlation id. A job keeps the request id of the work that caused it. */
  readonly request: string;
  /** Principal id of the work that caused this job (workers and Clock). */
  readonly origin?: string;
}

/** Id of a caller who never authenticated. */
export const ANONYMOUS = "anonymous";

/** A handler's registration: what a worker or Clock job runs with. */
export interface JobIdentity {
  /** Flow name. The principal id is `system:<handler>`. */
  readonly handler: string;
  /** Scopes the registration declares. Read at run time, never stored. */
  readonly grants: readonly string[];
  /** Who caused the job. Absent for a schedule. */
  readonly origin?: SignalOrigin;
  /** The registration the job runs for, so a resume reads that registration's grants. */
  readonly via?: JobVia;
}

/** A job registration: a Signal, a Clock, or a CDC table. */
export interface JobVia {
  readonly kind: "signal" | "clock" | "cdc";
  /** Signal name, Clock name, or table name. */
  readonly name: string;
}

/** What authentication left on the request, as read by {@link identityOf}. */
export interface AuthnFacts {
  readonly userId: string | null;
  readonly operatorId: string | null;
  readonly apiKeyId?: string | null;
  readonly scopes: Iterable<string>;
}

/**
 * Surface for a trigger kind.
 *
 * @param kind - `Trigger["kind"]`
 * @param trusted - Console-trusted invoke
 */
export function surfaceOf(kind: string, trusted: boolean): PrincipalSurface {
  if (trusted) return "console";
  if (kind === "http") return "http";
  if (kind === "mcp") return "mcp";
  return kind === "clock" || kind === "every" ? "clock" : "worker";
}

/**
 * Build the Principal. One function for every surface.
 *
 * @param surface - Where the work came in
 * @param request - Correlation id (a job's own run id when it has no origin)
 * @param tenant - Resolved tenant id
 * @param authn - Authentication facts (HTTP, Console, MCP)
 * @param job - Registration (worker, Clock)
 */
export function identityOf(
  surface: PrincipalSurface,
  request: string,
  tenant: string | null,
  authn: AuthnFacts,
  job?: JobIdentity,
): Principal {
  if (job !== undefined) {
    const origin = job.origin;
    return {
      id: `system:${job.handler}`,
      kind: "system",
      tenant: origin?.tenant ?? tenant,
      scopes: Object.freeze([...job.grants]),
      surface,
      request: origin?.request ?? request,
      ...(origin !== undefined ? { origin: origin.principal } : {}),
    };
  }
  const scopes = Object.freeze([...authn.scopes]);
  const { userId, operatorId, apiKeyId } = authn;
  if (apiKeyId) {
    // A key is its own principal, with the key's scopes. Its creator is only the actor.
    const creator = operatorId ?? userId;
    return {
      id: `service:${apiKeyId}`,
      kind: "service",
      tenant,
      scopes,
      surface,
      ...(creator !== null ? { actor: creator } : {}),
      request,
    };
  }
  if (operatorId !== null) {
    // An operator acting as a user is that user, with the operator as actor.
    return userId !== null
      ? { id: userId, kind: "user", tenant, scopes, surface, actor: operatorId, request }
      : { id: operatorId, kind: "operator", tenant, scopes, surface, request };
  }
  return {
    id: userId ?? ANONYMOUS,
    kind: "user",
    tenant,
    scopes,
    surface,
    request,
  };
}
