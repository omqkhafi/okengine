/**
 * Channel binder — which driver gets a send, when the drivers come from config.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateVapidKeys } from "sently/transports/webpush";
import { defineConfig, type ConfigEnv, type DriversConfig } from "../../config/index.ts";
import { channel } from "../../elements/channel/declare.ts";
import { createReceiptLedger } from "../../elements/channel/receipts.ts";
import { oke } from "../app.ts";
import type { BootOptions } from "../boot.ts";
import { flow, resetFlowSeq } from "../flow.ts";
import { on, resetBindings } from "../on.ts";
import { http } from "../triggers.ts";
import { bindChannel, smtpOptionsFromEnv } from "./channel.ts";

const KEYS = [
  "SMTP_URL",
  "OKE_CHANNEL_EMAIL_URL",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "RESEND_API_KEY",
  "TAQNYAT_BEARER_TOKEN",
  "TAQNYAT_SENDER",
  "WHATSAPP_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "FCM_PROJECT_ID",
  "FCM_CLIENT_EMAIL",
  "FCM_PRIVATE_KEY",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
] as const;

const saved = new Map<string, string | undefined>();
const realFetch = globalThis.fetch;
let hosts: string[] = [];

const base64url = (bytes: ArrayBuffer | Uint8Array): string =>
  Buffer.from(bytes as Uint8Array).toString("base64url");

/** A browser subscription with real P-256 keys, on a push host sently accepts. */
async function subscription() {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  return {
    endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
    keys: {
      p256dh: base64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
      auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}

async function fcmPrivateKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const body = Buffer.from(der).toString("base64");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

async function setProviderEnv(): Promise<void> {
  const vapid = await generateVapidKeys();
  Object.assign(process.env, {
    SMTP_URL: "smtp://127.0.0.1:1",
    RESEND_API_KEY: "key",
    TAQNYAT_BEARER_TOKEN: "token",
    TAQNYAT_SENDER: "Brand",
    WHATSAPP_TOKEN: "token",
    WHATSAPP_PHONE_NUMBER_ID: "1",
    FCM_PROJECT_ID: "shop",
    FCM_CLIENT_EMAIL: "push@shop.iam.gserviceaccount.com",
    FCM_PRIVATE_KEY: await fcmPrivateKey(),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:ops@example.com",
  });
}

beforeEach(async () => {
  for (const key of KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  await setProviderEnv();
  hosts = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).host);
    return Response.json({ access_token: "at", expires_in: 3600, name: "m", statusCode: 201 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const templates = [
  channel.email().template("mail"),
  channel.sms().template("sms"),
  channel.whatsapp().template("whatsapp"),
  channel.push().template("push"),
];

type ChannelPins = NonNullable<DriversConfig["channel"]>;

const boot = (drivers: ChannelPins): BootOptions =>
  ({ config: { drivers: { channel: drivers } }, channel: { templates } }) as BootOptions;

const bind = (drivers: ChannelPins, env: ConfigEnv = "test") =>
  bindChannel(boot(drivers), env, () => 1, false);

describe("a medium with its own driver next to email: console", () => {
  // `attempt` is the provider name the transport reports.
  for (const [medium, id, host, attempt] of [
    ["sms", "taqnyat", "api.taqnyat.sa", "taqnyat-sms"],
    ["whatsapp", "wa-cloud", "graph.facebook.com", "whatsapp-cloud"],
    ["push", "fcm", "fcm.googleapis.com", "fcm"],
  ] as const) {
    test(`${medium}: ${id} gets the send, the console none`, async () => {
      const runtime = await bind({ email: "console", [medium]: id });
      const result = await runtime.send(medium, { to: "+966500000000" });
      expect(hosts).toContain(host);
      expect(result.attempts.map((a) => a.driverId)).toEqual([attempt]);
    });
  }

  test("email: its own driver gets the send, console on the rest", async () => {
    const runtime = await bind({ email: "smtp", sms: "console" });
    const result = await runtime.send("mail", { to: "a@example.com" });
    expect(result.attempts.map((a) => a.driverId)).toEqual(["smtp"]);
  });
});

describe("console on one medium next to email: smtp", () => {
  for (const medium of ["sms", "whatsapp", "push"] as const) {
    test(`${medium} goes to the console, a failed email does not`, async () => {
      const runtime = await bind({ email: "smtp", [medium]: "console" });
      const sent = await runtime.send(medium, { to: "+966500000000" });
      expect(sent).toMatchObject({ ok: true, driverId: "console" });

      const mail = await runtime.send("mail", { to: "a@example.com" });
      expect(mail.ok).toBe(false);
      expect(mail.attempts.map((a) => a.driverId)).toEqual(["smtp"]);
    });
  }
});

describe("push from config", () => {
  for (const id of ["fcm", "webpush"] as const) {
    test(`${id} opens`, async () => {
      const runtime = await bind({ email: "console", push: id });
      expect(runtime.drivers.map((d) => d.id)).toEqual(["console", id]);
    });
  }

  for (const [id, name] of [
    ["fcm", "FCM_PROJECT_ID"],
    ["fcm", "FCM_CLIENT_EMAIL"],
    ["fcm", "FCM_PRIVATE_KEY"],
    ["webpush", "VAPID_PUBLIC_KEY"],
    ["webpush", "VAPID_PRIVATE_KEY"],
    ["webpush", "VAPID_SUBJECT"],
  ] as const) {
    test(`${id} without ${name} stops boot`, async () => {
      delete process.env[name];
      await expect(bind({ email: "console", push: id })).rejects.toThrow(
        `oke boot: ${id} channel needs ${name}`,
      );
    });
  }

  test("an unknown id stops boot", async () => {
    await expect(bind({ email: "console", push: "apns" })).rejects.toThrow(
      'oke boot: unknown push channel driver "apns"',
    );
  });
});

describe("a prod-only pin", () => {
  const pins: ChannelPins = { email: "console", whatsapp: { prod: "wa-cloud" } };

  for (const env of ["dev", "test"] as const) {
    test(`whatsapp: ${env} goes to the inbox with no network call`, async () => {
      const runtime = await bind(pins, env);
      const result = await runtime.send("whatsapp", { to: "+966500000000" });
      expect(result).toMatchObject({ ok: true, driverId: "console" });
      expect(hosts).toEqual([]);
    });
  }

  test("whatsapp: prod calls the provider", async () => {
    const runtime = await bind(pins, "prod");
    await runtime.send("whatsapp", { to: "+966500000000" });
    expect(hosts).toEqual(["graph.facebook.com"]);
  });

  for (const env of ["dev", "test"] as const) {
    test(`push: ${env} boots without the FCM variables`, async () => {
      delete process.env.FCM_PROJECT_ID;
      delete process.env.FCM_CLIENT_EMAIL;
      delete process.env.FCM_PRIVATE_KEY;
      const runtime = await bind({ email: "console", push: { prod: "fcm" } }, env);
      expect(runtime.drivers.map((d) => d.id)).toEqual(["console"]);
    });
  }

  test("push: prod without the FCM variables stops boot", async () => {
    delete process.env.FCM_PROJECT_ID;
    await expect(bind({ email: "console", push: { prod: "fcm" } }, "prod")).rejects.toThrow(
      "oke boot: fcm channel needs FCM_PROJECT_ID",
    );
  });

  test("next to email: smtp, dev has no driver", async () => {
    const runtime = await bind({ email: "smtp", whatsapp: { prod: "wa-cloud" } }, "dev");
    const result = await runtime.send("whatsapp", { to: "+966500000000" });
    expect(result).toMatchObject({
      ok: false,
      attempts: [],
      error: "no driver for whatsapp: drivers.channel.whatsapp has no pin for this environment",
    });
    expect(hosts).toEqual([]);
  });
});

/** The channel block as an `oke.config.ts` hands it to boot. */
const defined = (pins: ChannelPins): ChannelPins =>
  defineConfig({ drivers: { channel: pins } }).drivers!.channel!;

describe("a prod-only pin through defineConfig", () => {
  for (const [medium, id, host] of [
    ["sms", "taqnyat", "api.taqnyat.sa"],
    ["whatsapp", "wa-cloud", "graph.facebook.com"],
  ] as const) {
    const pins = () => defined({ email: "console", [medium]: { prod: id } });

    test(`${medium}: dev goes to the inbox with no network call`, async () => {
      const runtime = await bind(pins(), "dev");
      const result = await runtime.send(medium, { to: "+966500000000" });
      expect(result).toMatchObject({ ok: true, driverId: "console" });
      expect(hosts).toEqual([]);
    });

    test(`${medium}: prod calls the provider`, async () => {
      const runtime = await bind(pins(), "prod");
      await runtime.send(medium, { to: "+966500000000" });
      expect(hosts).toEqual([host]);
    });
  }

  const push = () => defined({ email: "console", push: { prod: "fcm" } });

  test("push: dev boots without the FCM variables", async () => {
    delete process.env.FCM_PROJECT_ID;
    delete process.env.FCM_CLIENT_EMAIL;
    delete process.env.FCM_PRIVATE_KEY;
    const runtime = await bind(push(), "dev");
    const result = await runtime.send("push", { to: "device" });
    expect(result).toMatchObject({ ok: true, driverId: "console" });
    expect(hosts).toEqual([]);
  });

  test("push: prod calls the provider", async () => {
    const runtime = await bind(push(), "prod");
    await runtime.send("push", { to: "device" });
    expect(hosts).toContain("fcm.googleapis.com");
  });

  for (const [env, id] of [
    ["dev", "smtp"],
    ["prod", "resend"],
  ] as const) {
    test(`email: ${env} opens ${id}`, async () => {
      const runtime = await bind(defined({ email: { prod: "resend" } }), env);
      expect(runtime.drivers.map((d) => d.id)).toEqual([id]);
    });
  }
});

describe("a bare string pin", () => {
  for (const env of ["dev", "test", "prod"] as const) {
    test(`applies in ${env}`, async () => {
      const runtime = await bind({ email: "console", whatsapp: "wa-cloud", push: "fcm" }, env);
      expect(runtime.drivers.map((d) => d.id)).toEqual(["console", "wa-cloud", "fcm"]);
    });
  }
});

describe("fx.send", () => {
  test("a booted app sends a Web Push to a subscription", async () => {
    resetBindings();
    resetFlowSeq();
    const pushSubscription = await subscription();
    const receipts = createReceiptLedger();
    on(
      http.post("/notify").public(),
      flow("notify", {
        effects: { sends: ["push"] },
        do: (_input, fx) => fx.send("push", { pushSubscription }),
      }),
    );
    const app = oke({ name: "push-app", env: "test" });
    const options = boot({ email: "console", push: "webpush" });
    await app.boot({
      env: "test",
      startScheduler: false,
      config: options.config,
      channel: { templates, receipts },
    });
    try {
      const response = await app.fetch(new Request("http://x/notify", { method: "POST" }));
      expect(response.status).toBe(200);
      expect(hosts).toEqual(["fcm.googleapis.com"]);
      expect(receipts.all()).toEqual([
        expect.objectContaining({
          to: pushSubscription.endpoint,
          status: "sent",
          driverId: "webpush",
        }),
      ]);
    } finally {
      await app.stop();
    }
  });
});

describe("no driver for a medium", () => {
  test("the result and the receipt name the medium and the config key", async () => {
    const runtime = await bind({ email: "smtp" });
    const error = "no driver for push: drivers.channel.push has no pin for this environment";
    const result = await runtime.send("push", { to: "device" });
    expect(result).toMatchObject({ ok: false, attempts: [], error });
    expect(runtime.receipts.all()).toEqual([expect.objectContaining({ error })]);
  });
});

describe("SMTP_URL", () => {
  for (const [url, expected] of [
    ["smtp://mail.test", { port: 587 }],
    ["smtps://mail.test", { port: 465, secure: true }],
    ["smtps://mail.test:2465", { port: 2465, secure: true }],
    ["smtp://mail.test:465", { port: 465 }],
  ] as const) {
    test(url, () => {
      process.env.SMTP_URL = url;
      expect(smtpOptionsFromEnv()).toEqual({ host: "mail.test", ...expected });
    });
  }

  test("smtps:// speaks TLS from the first byte on any port", async () => {
    const first = Promise.withResolvers<number>();
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, bytes) {
          first.resolve(bytes[0]!);
          socket.end();
        },
      },
    });
    try {
      process.env.SMTP_URL = `smtps://127.0.0.1:${server.port}`;
      const runtime = await bind({ email: "smtp" });
      const sending = runtime.send("mail", { to: "a@example.com" });
      // 0x16 = TLS handshake record.
      expect(await first.promise).toBe(0x16);
      expect((await sending).ok).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});
