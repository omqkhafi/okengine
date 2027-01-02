/**
 * Option bags of the channel, live, AI and search calls on `fx`.
 *
 * @module
 */

import type { ChannelMessage } from "../../drivers/channel-types.ts";
import type { NamedRef } from "./refs.ts";

/** What `fx.send` answers. A refused send is `ok: false` with the reason in `error`. */
export interface FxSendResult {
  readonly ok: boolean;
  readonly error?: string;
}

/** Options for {@link Fx.send}. */
export interface FxSendOptions {
  readonly to?: string;
  readonly via?: readonly NamedRef[];
  readonly data?: Record<string, unknown>;
  /** Explicit recipient locale (wins over profile / Accept-Language). */
  readonly locale?: string;
  /** Profile locale for the channel resolution chain. */
  readonly profileLocale?: string;
  /** Raw `Accept-Language` header value. */
  readonly acceptLanguage?: string;
  /** Web Push subscription. Its endpoint is the recipient when `to` is missing. */
  readonly pushSubscription?: ChannelMessage["pushSubscription"];
}

/** Options for {@link Fx.sendOtp} (provider-managed SMS OTP). */
export interface FxSendOtpOptions {
  /** Recipient phone number (E.164). */
  readonly to: string;
  /** Unique id for this verification flow (required again on verify). */
  readonly requestId: string;
  /** Message language (`en` or `ar`). */
  readonly lang?: "en" | "ar";
  /** Optional note appended to the OTP SMS. */
  readonly note?: string;
  /** Sender id override. */
  readonly from?: string;
}

/** Options for {@link Fx.verifyOtp}. */
export interface FxVerifyOtpOptions {
  /** Recipient phone number (same as send). */
  readonly to: string;
  /** Same {@link FxSendOtpOptions.requestId} used when sending. */
  readonly requestId: string;
  /** OTP code the user entered. */
  readonly code: string;
  /** Message language (`en` or `ar`). */
  readonly lang?: "en" | "ar";
  /** Sender id override. */
  readonly from?: string;
  /** Optional note. */
  readonly note?: string;
}

/** A table of the scoped client that declares `watch: watch()`. */
export interface LiveTable {
  readonly find: (...args: never[]) => unknown;
  readonly watch: (...args: never[]) => unknown;
}

/**
 * What `find` of that table takes, with `limit` required: read off the live form
 * of `watch`, OKModel's last overload of it (`find` has too many to infer from).
 */
export type LiveQuery<T extends LiveTable> = T extends {
  watch(options: infer O, handler: never): unknown;
}
  ? O extends { readonly query: infer Q }
    ? // OKModel's excess-key guard leaves `never` keys here; they are not options.
      { [K in keyof Q as [Q[K]] extends [never] ? never : K]: Q[K] } & { readonly limit: number }
    : never
  : never;

/** Options for {@link Fx.deliverOtp} (Tier-2 multi-channel delivery). */
export interface FxDeliverOtpOptions {
  /** Preferred channel order. */
  readonly channels: readonly ("sms" | "whatsapp" | "email")[];
  /** Template name per medium. */
  readonly templates: Readonly<Partial<Record<"sms" | "whatsapp" | "email", string>>>;
  readonly email?: string;
  readonly phone?: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly locale?: string;
  /** Explicit single-channel resend — no cross-medium failover. */
  readonly only?: "sms" | "whatsapp" | "email";
}

/** Options for {@link Fx.ask}. */
export interface FxAskOptions {
  readonly via?: readonly NamedRef[];
  /** Per-call deadline — overrides prompt `timeout` (`"30s"` or ms). */
  readonly timeout?: string | number;
  /** Flow refs offered as tools — each model call goes through `fx.call`. */
  readonly tools?: readonly NamedRef[];
  /** Bound on tool invocations (default 6). */
  readonly maxSteps?: number;
  /** Yield AG-UI events instead of resolving to the validated object. */
  readonly stream?: boolean;
}
