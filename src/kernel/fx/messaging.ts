/**
 * `fx` calls that leave the run: `emit`, `deadLetters`, `live`, `call`, `send` and the OTP calls.
 *
 * @module
 */

import type { CreateFxOptions } from "./options.ts";
import type { FxAuth, FxOperator } from "./principal.ts";
import type { Principal } from "../principal.ts";
import type { FxGated } from "./gate.ts";
import type { Fx } from "./interface.ts";
import {
  resolveName,
  signalReadRef,
  type NamedRef,
  type FxCallInput,
  type FxCallResult,
} from "./refs.ts";
import type { SignalEmitOptions } from "../../drivers/signal-types.ts";
import { currentSignalTransaction } from "../signal-tx.ts";
import { loadFxLiveStream } from "../fx-load.ts";
import type { JsonStreamResult } from "../json-result.ts";
import { isMcpToolRef } from "../../manifest/mcp-ref.ts";
import { currentAbortSignal } from "../abort-scope.ts";
import type { EffectExternal } from "../effects.ts";
import { isDryRun, recordWouldHaveFired } from "../dry-run.ts";

/**
 * The arguments are the run state `createFxContext` closes over; positional so
 * that no property names reach the edge bundle.
 *
 * @param liveLimits - Open live reads are counted against this identity
 * @param locale - Locale of the run
 */
export function createMessagingMethods(
  options: CreateFxOptions,
  auth: FxAuth,
  operator: FxOperator,
  identity: () => Principal,
  gated: FxGated,
  liveLimits: NonNullable<CreateFxOptions["liveLimits"]>,
  locale: string,
): Pick<
  Fx,
  "emit" | "deadLetters" | "live" | "call" | "send" | "sendOtp" | "verifyOtp" | "deliverOtp"
> {
  return {
    emit(signal: NamedRef, payload?: unknown, emitOptions?: SignalEmitOptions) {
      const name = resolveName(signal);
      return gated("emit", name, async () => {
        const who = identity();
        const merged: SignalEmitOptions = {
          origin: { principal: who.id, tenant: who.tenant, request: who.request },
          ...emitOptions,
          ...(options.runId !== undefined && emitOptions?.parentRunId === undefined
            ? { parentRunId: options.runId }
            : {}),
        };
        const pending = currentSignalTransaction();
        if (pending) {
          await pending.emit(name, payload, merged);
          return;
        }
        if (options.signalRuntime) {
          await options.signalRuntime.emit(name, payload, merged);
        }
      });
    },
    deadLetters(signal: NamedRef) {
      const name = resolveName(signal);
      return gated("read", signalReadRef(name), async () => {
        if (!options.signalRuntime) {
          throw new Error("fx.deadLetters requires a bound signal runtime");
        }
        return options.signalRuntime.deadLetters(name);
      });
    },
    live(
      signal: unknown,
      opts?: {
        readonly match?: (payload: unknown) => boolean;
        readonly afterId?: string;
        readonly query?: unknown;
      },
    ) {
      // A table of the client (`find`) is a live read; a signal has a name only.
      if (typeof (signal as { find?: unknown } | null)?.find === "function" || opts?.query) {
        return loadFxLiveStream().createLiveReadStream({
          table: signal,
          query: opts?.query,
          afterId: opts?.afterId ?? options.lastEventId,
          principal:
            auth.userId !== null
              ? `user:${auth.userId}`
              : auth.apiKeyId
                ? `key:${auth.apiKeyId}`
                : operator.id !== null
                  ? `operator:${operator.id}`
                  : null,
          limits: liveLimits,
          watchPrincipal: options.watchPrincipal,
        }) as JsonStreamResult;
      }
      return loadFxLiveStream().createLiveStream({
        name: resolveName(signal as NamedRef),
        afterId: opts?.afterId ?? options.lastEventId,
        match: opts?.match,
        gated,
        signalRuntime: options.signalRuntime,
        watchPrincipal: options.watchPrincipal,
      }) as JsonStreamResult;
    },
    call<F extends NamedRef>(flow: F, input?: FxCallInput<F>): FxCallResult<F> {
      const name = resolveName(flow);
      return gated("call", name, async () => {
        if (isMcpToolRef(name)) {
          if (!options.aiRuntime) {
            throw new Error(`fx.call: AI runtime is not configured for MCP tool "${name}"`);
          }
          return options.aiRuntime.callMcp(name, input, currentAbortSignal());
        }
        if (options.callHandler) {
          return options.callHandler(name, input);
        }
        return undefined;
      }) as FxCallResult<F>;
    },
    send(template, opts) {
      const name = resolveName(template);
      let sendExternal: EffectExternal | undefined;
      return gated(
        "send",
        name,
        async () => {
          // Dry-run: record "would have fired" — never contact a real channel
          // (console §9.1 · §9.3 · §9.4).
          if (isDryRun()) {
            recordWouldHaveFired("send", name);
            return { ok: true as const };
          }
          if (options.channelRuntime) {
            const result = await options.channelRuntime.send(name, {
              to: opts?.to || opts?.pushSubscription?.endpoint || "",
              data: opts?.data,
              via: opts?.via?.map(resolveName),
              locale: opts?.locale ?? locale,
              profileLocale: opts?.profileLocale,
              acceptLanguage: opts?.acceptLanguage,
              pushSubscription: opts?.pushSubscription,
            });
            sendExternal = result.external;
            return result.ok
              ? { ok: true as const }
              : {
                  ok: false as const,
                  ...(result.error !== undefined ? { error: result.error } : {}),
                };
          }
          return { ok: true as const };
        },
        () => sendExternal,
      );
    },
    sendOtp(opts) {
      return gated("send", "sms-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "sms-otp");
          return { ok: true as const };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.sendOtp needs a bound Channel — declare channel and set drivers.channel.sms (e.g. taqnyat)",
          );
        }
        await options.channelRuntime.sendOtp({
          to: opts.to,
          requestId: opts.requestId,
          ...(opts.lang ? { lang: opts.lang } : {}),
          ...(opts.note ? { note: opts.note } : {}),
          ...(opts.from ? { from: opts.from } : {}),
        });
        return { ok: true as const };
      });
    },
    verifyOtp(opts) {
      return gated("send", "sms-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "sms-otp");
          return { ok: true as const };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.verifyOtp needs a bound Channel — declare channel and set drivers.channel.sms (e.g. taqnyat)",
          );
        }
        await options.channelRuntime.verifyOtp({
          to: opts.to,
          requestId: opts.requestId,
          code: opts.code,
          ...(opts.lang ? { lang: opts.lang } : {}),
          ...(opts.from ? { from: opts.from } : {}),
          ...(opts.note ? { note: opts.note } : {}),
        });
        return { ok: true as const };
      });
    },
    deliverOtp(opts) {
      return gated("send", "auth-otp", async () => {
        if (isDryRun()) {
          recordWouldHaveFired("send", "auth-otp");
          return { ok: true as const, channel: opts.only ?? opts.channels[0] ?? "email" };
        }
        if (!options.channelRuntime) {
          throw new Error(
            "fx.deliverOtp needs a bound Channel — declare channel templates and drivers for the configured media",
          );
        }
        const result = await options.channelRuntime.deliverOtp({
          channels: opts.channels,
          templates: opts.templates,
          ...(opts.email ? { email: opts.email } : {}),
          ...(opts.phone ? { phone: opts.phone } : {}),
          data: opts.data,
          ...(opts.locale ? { locale: opts.locale } : {}),
          ...(opts.only ? { only: opts.only } : {}),
        });
        return { ok: true as const, channel: result.channel };
      });
    },
  };
}
