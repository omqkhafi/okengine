/**
 * Lazy channel binder — loaded only when Channel is declared.
 */

import { resolveDriverId, type ConfigEnv } from "../../config/index.ts";
import {
  CHANNEL_EMAIL_DEFAULTS,
  CHANNEL_PUSH_DEFAULTS,
  CHANNEL_SMS_DEFAULTS,
  CHANNEL_WHATSAPP_DEFAULTS,
} from "../../config/driver-defaults.ts";
import { affectedRows } from "../../drivers/affected-rows.ts";
import { sharedPostgresClient, toPostgresParams } from "../../drivers/postgres.ts";
import type { PostgresClientLike } from "../../drivers/postgres.ts";
import { openConsoleChannel } from "../../drivers/channel-console.ts";
import { openFcmChannel } from "../../drivers/channel-fcm.ts";
import { openMsegatChannel } from "../../drivers/channel-msegat.ts";
import { openResendChannel } from "../../drivers/channel-resend.ts";
import { openSmtpChannel } from "../../drivers/channel-smtp.ts";
import { openSndrChannel } from "../../drivers/channel-sndr.ts";
import { openTaqnyatChannel } from "../../drivers/channel-taqnyat.ts";
import { openTaqnyatMailChannel } from "../../drivers/channel-taqnyat-mail.ts";
import { openTaqnyatWhatsAppChannel } from "../../drivers/channel-taqnyat-whatsapp.ts";
import { openUnifonicChannel } from "../../drivers/channel-unifonic.ts";
import { openWaCloudChannel } from "../../drivers/channel-wa-cloud.ts";
import { openWebPushChannel } from "../../drivers/channel-webpush.ts";
import type {
  ChannelDriver,
  ChannelMediumId,
  ChannelOpenOptions,
} from "../../drivers/channel-types.ts";
import { createChannelRuntime, type ChannelRuntime } from "../../elements/channel.ts";
import {
  openPostgresChannelLedger,
  type ChannelLedgerSql,
  type PostgresChannelLedger,
} from "../../elements/channel/sql-ledger.ts";
import type { BootOptions } from "../boot.ts";
import { engineStateOf, type EngineModelSource } from "./engine-state.ts";

/**
 * Query/exec wrapper over the shared Bun.SQL pool.
 *
 * @param client - Shared postgres client
 */
export function asChannelSql(client: PostgresClientLike): ChannelLedgerSql {
  return {
    async query(sql, params = []) {
      const result = await client.unsafe(toPostgresParams(sql, params), [...params]);
      if (Array.isArray(result)) return result as Record<string, unknown>[];
      return Array.from(result as ArrayLike<Record<string, unknown>>);
    },
    async exec(sql, params = []) {
      const result = await client.unsafe(toPostgresParams(sql, params), [...params]);
      return { changes: affectedRows(result) };
    },
  };
}

/**
 * Durable ledger outside `test`: on the engine's OKModel store when a
 * `store.sql` schema carries the engine tables, else when a SQL URL is set.
 * Injected stores win. `test` stays in memory.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param source - Store runtime, asked for the engine's OKModel client
 */
async function maybeLedger(
  options: BootOptions,
  env: ConfigEnv,
  source?: EngineModelSource,
): Promise<PostgresChannelLedger | undefined> {
  if (env === "test") return undefined;
  if (options.channel?.suppression && options.channel.receipts) return undefined;
  const engine = await engineStateOf(source);
  if (engine) return engine.channelLedger();
  const url = process.env.DATABASE_URL ?? process.env.OKE_STORE_SQL_URL;
  if (!url) return undefined;
  return openPostgresChannelLedger(asChannelSql(sharedPostgresClient(url)));
}

/**
 * Construct a Channel runtime.
 *
 * When `options.channel.drivers` is omitted, each medium gets the driver
 * `drivers.channel.<medium>` resolves to. The console inbox takes the mediums
 * whose id is `console`, and the ones with no id when email is `console`.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param now - Clock
 * @param docker - Prefer compose SMTP when active
 * @param source - Store runtime, asked for the engine's OKModel client
 */
export async function bindChannel(
  options: BootOptions,
  env: ConfigEnv,
  now: () => number,
  docker = false,
  source?: EngineModelSource,
): Promise<ChannelRuntime> {
  const ledger = await maybeLedger(options, env, source);
  return createChannelRuntime({
    ...(options.channel ?? {}),
    drivers: options.channel?.drivers ?? defaultDrivers(options, env, docker),
    now,
    ...(ledger
      ? {
          suppression: options.channel?.suppression ?? ledger.suppression,
          receipts: options.channel?.receipts ?? ledger.receipts,
          refresh: () => ledger.reload(),
        }
      : {}),
  });
}

function defaultDrivers(options: BootOptions, env: ConfigEnv, docker: boolean): ChannelDriver[] {
  const email = resolveEmailDriverId(options, env, docker);
  const drivers: ChannelDriver[] = [];
  const inbox: ChannelMediumId[] = [];
  if (email === "console") inbox.push("email");
  else drivers.push(emailDriverFor(email, docker));

  const others = [
    ["sms", resolveSmsDriverId(options, env), smsDriverFor],
    ["whatsapp", resolveWhatsappDriverId(options, env), whatsappDriverFor],
    ["push", resolvePushDriverId(options, env), pushDriverFor],
  ] as const;
  for (const [medium, id, open] of others) {
    if (id === "console" || (!id && email === "console")) inbox.push(medium);
    else if (id) drivers.push(open(id));
  }
  if (inbox.length > 0) drivers.unshift(openConsoleChannel({ mediums: inbox }));
  return drivers;
}

function emailDriverFor(id: string, docker: boolean): ChannelDriver {
  if (id === "smtp") return openSmtpChannel(smtpOptionsFromEnv(docker));
  if (id === "resend") return openResendChannel(resendOptionsFromEnv());
  if (id === "sndr") return openSndrChannel(sndrOptionsFromEnv());
  if (id === "taqnyat-mail") return openTaqnyatMailChannel(taqnyatMailOptionsFromEnv());
  throw new Error(`oke boot: unknown email channel driver "${id}"`);
}

function smsDriverFor(id: string): ChannelDriver {
  if (id === "taqnyat") return openTaqnyatChannel(taqnyatOptionsFromEnv());
  if (id === "msegat") return openMsegatChannel(msegatOptionsFromEnv());
  if (id === "unifonic") return openUnifonicChannel(unifonicOptionsFromEnv());
  throw new Error(`oke boot: unknown sms channel driver "${id}"`);
}

/**
 * Resolve the configured email driver for one environment.
 *
 * @param options - Boot options
 * @param env - Active environment
 * @param docker - Docker mode
 */
export function resolveEmailDriverId(
  options: BootOptions,
  env: ConfigEnv,
  docker: boolean,
): string {
  void docker;
  // Defaults cover every ConfigEnv key, so this is never undefined.
  return resolveDriverId(options.config?.drivers?.channel?.email, env, CHANNEL_EMAIL_DEFAULTS)!;
}

/**
 * Resolve the configured SMS driver for one environment.
 *
 * @param options - Boot options
 * @param env - Active environment
 */
export function resolveSmsDriverId(options: BootOptions, env: ConfigEnv): string | undefined {
  return resolveDriverId(options.config?.drivers?.channel?.sms, env, CHANNEL_SMS_DEFAULTS);
}

/**
 * Resolve the configured WhatsApp driver for one environment.
 *
 * @param options - Boot options
 * @param env - Active environment
 */
export function resolveWhatsappDriverId(options: BootOptions, env: ConfigEnv): string | undefined {
  return resolveDriverId(
    options.config?.drivers?.channel?.whatsapp,
    env,
    CHANNEL_WHATSAPP_DEFAULTS,
  );
}

function whatsappDriverFor(id: string): ChannelDriver {
  if (id === "taqnyat-whatsapp") return openTaqnyatWhatsAppChannel(taqnyatWhatsAppOptionsFromEnv());
  if (id === "wa-cloud") return openWaCloudChannel(waCloudOptionsFromEnv());
  throw new Error(`oke boot: unknown whatsapp channel driver "${id}"`);
}

/**
 * Resolve the configured push driver for one environment. No default.
 *
 * @param options - Boot options
 * @param env - Active environment
 */
export function resolvePushDriverId(options: BootOptions, env: ConfigEnv): string | undefined {
  return resolveDriverId(options.config?.drivers?.channel?.push, env, CHANNEL_PUSH_DEFAULTS);
}

function pushDriverFor(id: string): ChannelDriver {
  if (id === "fcm") return openFcmChannel(fcmOptionsFromEnv());
  if (id === "webpush") return openWebPushChannel(webPushOptionsFromEnv());
  throw new Error(`oke boot: unknown push channel driver "${id}"`);
}

/**
 * Resolve FCM service-account options from env.
 */
export function fcmOptionsFromEnv(): ChannelOpenOptions {
  const projectId = process.env.FCM_PROJECT_ID?.trim();
  const clientEmail = process.env.FCM_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FCM_PRIVATE_KEY?.trim();
  if (!projectId) throw new Error("oke boot: fcm channel needs FCM_PROJECT_ID");
  if (!clientEmail) throw new Error("oke boot: fcm channel needs FCM_CLIENT_EMAIL");
  if (!privateKey) throw new Error("oke boot: fcm channel needs FCM_PRIVATE_KEY");
  return { projectId, clientEmail, privateKey };
}

/**
 * Resolve Web Push (VAPID) options from env.
 */
export function webPushOptionsFromEnv(): ChannelOpenOptions {
  const vapidPublicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const vapidSubject = process.env.VAPID_SUBJECT?.trim();
  if (!vapidPublicKey) throw new Error("oke boot: webpush channel needs VAPID_PUBLIC_KEY");
  if (!vapidPrivateKey) throw new Error("oke boot: webpush channel needs VAPID_PRIVATE_KEY");
  if (!vapidSubject) throw new Error("oke boot: webpush channel needs VAPID_SUBJECT");
  return { vapidPublicKey, vapidPrivateKey, vapidSubject };
}

/**
 * Resolve Taqnyat WhatsApp options from env.
 */
export function taqnyatWhatsAppOptionsFromEnv(): ChannelOpenOptions {
  const bearerToken =
    process.env.TAQNYAT_WHATSAPP_TOKEN?.trim() ??
    process.env.TAQNYAT_BEARER_TOKEN?.trim() ??
    process.env.TAQNYAT_TOKEN?.trim();
  if (!bearerToken) {
    throw new Error(
      "oke boot: taqnyat-whatsapp channel needs TAQNYAT_WHATSAPP_TOKEN (or TAQNYAT_BEARER_TOKEN)",
    );
  }
  return { bearerToken };
}

/**
 * Resolve WhatsApp Cloud API options from env.
 */
export function waCloudOptionsFromEnv(): ChannelOpenOptions {
  const token = process.env.WHATSAPP_TOKEN?.trim() ?? process.env.WA_CLOUD_TOKEN?.trim();
  const from =
    process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() ?? process.env.WA_CLOUD_PHONE_NUMBER_ID?.trim();
  if (!token || !from) {
    throw new Error("oke boot: wa-cloud channel needs WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID");
  }
  return { token, from };
}

/**
 * Resolve SMTP connection options from `SMTP_URL` plus optional auth overrides.
 *
 * @param docker - Whether to include the docker-specific missing URL hint
 */
export function smtpOptionsFromEnv(docker = false): ChannelOpenOptions {
  const raw = process.env.SMTP_URL ?? process.env.OKE_CHANNEL_EMAIL_URL;
  if (!raw) {
    throw new Error(
      docker
        ? "oke boot: smtp driver needs SMTP_URL (did `oke dev -d` write .env.local?)"
        : "oke boot: smtp driver needs SMTP_URL",
    );
  }
  const url = new URL(raw);
  const tls = url.protocol === "smtps:";
  if (!tls && url.protocol !== "smtp:") {
    throw new Error("oke boot: SMTP_URL must use smtp:// or smtps://");
  }
  const urlUser = url.username ? decodeURIComponent(url.username) : undefined;
  const urlPass = url.password ? decodeURIComponent(url.password) : undefined;
  const user = process.env.SMTP_USER ?? urlUser;
  const pass = process.env.SMTP_PASSWORD ?? urlPass;
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : tls ? 465 : 587,
    ...(tls ? { secure: true } : {}),
    ...(user ? { user } : {}),
    ...(pass ? { pass } : {}),
  };
}

/**
 * Resolve Resend options from env.
 */
export function resendOptionsFromEnv(): ChannelOpenOptions {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error("oke boot: resend channel needs RESEND_API_KEY");
  return { apiKey };
}

/**
 * Resolve SNDR options from env.
 */
export function sndrOptionsFromEnv(): ChannelOpenOptions {
  const apiKey = process.env.SNDR_API_KEY?.trim();
  if (!apiKey) throw new Error("oke boot: sndr channel needs SNDR_API_KEY");
  const url = process.env.SNDR_BASE_URL?.trim();
  return { apiKey, ...(url ? { url } : {}) };
}

/**
 * Resolve Taqnyat SMS options from env.
 */
export function taqnyatOptionsFromEnv(): ChannelOpenOptions {
  const bearerToken = process.env.TAQNYAT_BEARER_TOKEN?.trim() ?? process.env.TAQNYAT_TOKEN?.trim();
  const sender = process.env.TAQNYAT_SENDER?.trim();
  if (!bearerToken) {
    throw new Error("oke boot: taqnyat channel needs TAQNYAT_BEARER_TOKEN");
  }
  if (!sender) throw new Error("oke boot: taqnyat channel needs TAQNYAT_SENDER");
  return { bearerToken, sender };
}

/**
 * Resolve Taqnyat Email options from env.
 */
export function taqnyatMailOptionsFromEnv(): ChannelOpenOptions {
  const bearerToken = process.env.TAQNYAT_MAIL_TOKEN?.trim();
  const campaignName = process.env.TAQNYAT_CAMPAIGN?.trim();
  if (!bearerToken) throw new Error("oke boot: taqnyat-mail channel needs TAQNYAT_MAIL_TOKEN");
  if (!campaignName) throw new Error("oke boot: taqnyat-mail channel needs TAQNYAT_CAMPAIGN");
  return { bearerToken, campaignName };
}

/**
 * Resolve Msegat SMS options from env.
 */
export function msegatOptionsFromEnv(): ChannelOpenOptions {
  const userName = process.env.MSEGAT_USERNAME?.trim();
  const apiKey = process.env.MSEGAT_API_KEY?.trim();
  const sender = process.env.MSEGAT_SENDER?.trim();
  if (!userName) throw new Error("oke boot: msegat channel needs MSEGAT_USERNAME");
  if (!apiKey) throw new Error("oke boot: msegat channel needs MSEGAT_API_KEY");
  if (!sender) throw new Error("oke boot: msegat channel needs MSEGAT_SENDER");
  return { userName, apiKey, sender };
}

/**
 * Resolve Unifonic SMS options from env.
 */
export function unifonicOptionsFromEnv(): ChannelOpenOptions {
  const appSid = process.env.UNIFONIC_APPSID?.trim() ?? process.env.UNIFONIC_APP_SID?.trim();
  const sender = process.env.UNIFONIC_SENDER?.trim();
  if (!appSid) throw new Error("oke boot: unifonic channel needs UNIFONIC_APPSID");
  return { appSid, ...(sender ? { sender } : {}) };
}
