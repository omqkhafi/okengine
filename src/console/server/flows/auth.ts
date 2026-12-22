/**
 * Setup claim, operator login/session flows and their contracts.
 *
 * @module
 */

import { z } from "zod";
import {
  authenticateOperator,
  BreachCheckError,
  createOperator,
  issueSession,
  PasswordPolicyError,
  type IssuedSession,
} from "../../../auth/index.ts";
import { fail, flow } from "../../../kernel/index.ts";
import { touchLoginRateLimit } from "../auth-rate.ts";
import { clearClaimCodeArtifact, verifyClaimCode } from "../claim.ts";
import type { ConsoleState } from "../state.ts";
import { consoleFailureMessage } from "../i18n.ts";
import { CONSOLE_PASSWORD_POLICY } from "../../password-policy.ts";

export const SetupStatusOut = z.object({
  setupClosed: z.boolean(),
  claimRequired: z.boolean(),
});

export const ClaimIn = z.object({
  claimCode: z.string().min(1),
  email: z.string().email(),
  name: z.string().min(1),
  /** Matches {@link CONSOLE_PASSWORD_POLICY} (enforced again in createOperator). */
  password: z.string().min(12),
});

export const SessionOut = z.object({
  operatorId: z.string(),
  email: z.string(),
  name: z.string(),
  accessToken: z.string(),
  refreshToken: z.string(),
  accessExpiresAt: z.number(),
});

export const LoginIn = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const MeOut = z.object({
  operatorId: z.string(),
  email: z.string(),
  name: z.string(),
  setupClosed: z.boolean(),
});

export const SetupClosed = z.object({ reason: z.string() });

export const ClaimFailed = z.object({
  reason: z.string(),
  /** Password-policy detail lines when `reason` is `password_policy`. */
  reasons: z.array(z.string()).optional(),
});

export const AuthFailed = z.object({});

export const AuthRateLimited = z.object({ reason: z.string() });

export function createSetupStatus(state: ConsoleState) {
  return flow("console.setup.status", {
    plane: "operator",
    do: () => ({
      setupClosed: state.setupClosed,
      claimRequired: !state.setupClosed,
    }),
  });
}

export function createSetupClaim(state: ConsoleState) {
  return flow("console.setup.claim", {
    plane: "operator",
    do: async (input: z.infer<typeof ClaimIn>, fx) => {
      if (state.setupClosed) {
        const data = { reason: "first_operator_exists" };
        return fail("SetupClosed", data, {
          message: consoleFailureMessage("SetupClosed", data),
        });
      }
      const verified = verifyClaimCode(state.claim, input.claimCode, state.now);
      if (!verified.ok) {
        const data = { reason: verified.reason };
        return fail("ClaimFailed", data, {
          message: consoleFailureMessage("ClaimFailed", data),
        });
      }
      let op: Awaited<ReturnType<typeof createOperator>>;
      try {
        op = await createOperator(state.operators, {
          email: input.email,
          name: input.name,
          password: input.password,
          passwordPolicy: CONSOLE_PASSWORD_POLICY,
        });
      } catch (err) {
        if (err instanceof PasswordPolicyError) {
          const data = {
            reason: "password_policy",
            reasons: [...err.reasons],
          };
          return fail("ClaimFailed", data, {
            message: consoleFailureMessage("ClaimFailed", data),
          });
        }
        if (err instanceof BreachCheckError) {
          const data = { reason: "password_breached" };
          return fail("ClaimFailed", data, {
            message: consoleFailureMessage("ClaimFailed", data),
          });
        }
        throw err;
      }
      await state.persistOperator(op.id);
      clearClaimCodeArtifact(state.cwd);
      const issued = await issueOperatorSession(state, op.id);
      fx.log.info("console.setup.claim", { operatorId: op.id });
      return sessionPayload(op.id, op.email, op.name, issued);
    },
  });
}

export function createSessionLogin(state: ConsoleState) {
  return flow("console.session.login", {
    plane: "operator",
    do: async (input: z.infer<typeof LoginIn>, fx) => {
      if (touchLoginRateLimit(state.loginAttempts, input.email, state.now()) === "rate_limited") {
        return fail("AuthRateLimited", {
          reason: "too many login attempts; retry after 60s",
        });
      }
      const op = await authenticateOperator(state.operators, input.email, input.password);
      if (!op) return fail("AuthFailed", {});
      const issued = await issueOperatorSession(state, op.id);
      fx.log.info("console.session.login", { operatorId: op.id });
      return sessionPayload(op.id, op.email, op.name, issued);
    },
  });
}

export function createSessionMe(state: ConsoleState) {
  return flow("console.session.me", {
    plane: "operator",
    do: (_input, fx) => {
      const id = fx.operator.id;
      if (!id) return fail("AuthFailed", {});
      const op = state.operators.operators.get(id);
      if (!op) return fail("AuthFailed", {});
      return {
        operatorId: op.id,
        email: op.email,
        name: op.name,
        setupClosed: state.setupClosed,
      };
    },
  });
}

export function createSessionLogout() {
  return flow("console.session.logout", {
    plane: "operator",
    do: (_input, fx) => {
      fx.log.info("console.session.logout", {
        operatorId: fx.operator.id,
      });
      return { ok: true as const };
    },
  });
}

async function issueOperatorSession(
  state: ConsoleState,
  operatorId: string,
): Promise<IssuedSession> {
  const op = state.operators.operators.get(operatorId);
  if (op) op.lastSeenAt = state.now();
  const issued = await issueSession(
    state.sessions,
    {
      secret: state.secret,
      now: state.now,
      accessTtlMs: state.accessTtlMs,
    },
    {
      id: operatorId,
      plane: "operator",
      scopes: ["console:*"],
    },
  );
  await state.persistSessions();
  return issued;
}

function sessionPayload(operatorId: string, email: string, name: string, issued: IssuedSession) {
  return {
    operatorId,
    email,
    name,
    accessToken: issued.accessToken,
    refreshToken: issued.refreshToken,
    accessExpiresAt: issued.accessExpiresAt,
  };
}
