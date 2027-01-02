/**
 * Anonymous sign-in Gate auth method plugin.
 */

import { finishSignIn } from "../auth/finish-sign-in.ts";
import { IdentityError, provisionUser } from "../auth/identity.ts";
import { plugin, type PluginDef } from "../kernel/plugin.ts";
import {
  bindPublicAuth,
  createMethodRuntime,
  fail,
  flow,
  resolveSharedIdentities,
  type AuthMethodOptions,
  authSchemas,
} from "./auth/shared.ts";
import { newId } from "../kernel/new-id.ts";

/** Options for {@link anonymous}. */
export interface AnonymousPluginOptions extends AuthMethodOptions {
  /**
   * Reserved for future disposable emails (`user@domain`). Unused in v1.
   */
  readonly emailDomain?: string;
}

/**
 * Issue a user-plane session with a random principal id (no password).
 *
 * @param opts - Secret / session overrides
 */
export function anonymous(opts: AnonymousPluginOptions = {}): PluginDef {
  const { AuthFailed, AuthRateLimited, SessionTokensOut } = authSchemas();
  const runtime = createMethodRuntime(opts);
  const identities = resolveSharedIdentities(opts);

  const signInContract = {
    out: SessionTokensOut,
    errors: { AuthFailed, AuthRateLimited },
  };

  const signIn = flow("auth.signInAnonymous", {
    plane: "user",
    effects: {},
    do: async () => {
      let userId: string;
      try {
        userId = (
          await provisionUser(identities, {
            provider: "anonymous",
            providerAccountId: newId(),
            now: runtime.now,
          })
        ).user.id;
      } catch (err) {
        if (err instanceof IdentityError) {
          return fail("AuthFailed", { reason: "invalid_credentials" });
        }
        throw err;
      }
      return finishSignIn(
        { sessions: runtime.sessions, crypto: runtime.crypto, context: runtime.context },
        userId,
        false,
      );
    },
  });

  return plugin("anonymous", { version: "0.0.1", config: { method: "anonymous" } })
    .needs("auth")
    .binding(bindPublicAuth("/sign-in/anonymous", signIn, "signIn", signInContract));
}
