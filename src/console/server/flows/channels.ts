/**
 * Channel flows with their contracts.
 *
 * @module
 */

import { z } from "zod";
import { fail, flow } from "../../../kernel/index.ts";
import { isoAt } from "../iso-at.ts";
import type { ConsoleState } from "../state.ts";

export const ChannelNotFound = z.object({ template: z.string() });

const ChannelOutcomeOut = z.object({
  state: z.enum([
    "suppressed/opted-out",
    "suppressed/prior-bounce",
    "blocked/invalid-address",
    "soft-bounce",
    "hard-bounce",
    "provider-error",
    "delivered-then-complained",
  ]),
  count: z.number(),
  verdict: z.enum(["correct", "retry", "suppress", "review"]),
  weight: z.number(),
});

export const ChannelsListOut = z.object({
  face: z.enum(["inbox", "deliverability"]),
  production: z.boolean(),
  templates: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      medium: z.string(),
      locales: z.array(z.string()),
      from: z.string().nullable(),
      schema: z.unknown(),
    }),
  ),
  outcomes: z.array(ChannelOutcomeOut),
  fallback: z.object({
    template: z.string().nullable(),
    chainExample: z.string(),
    fallbackRate: z.number(),
    fallbackCount: z.number(),
    totalCount: z.number(),
    weeklyDeltaUsd: z.number(),
    primaryMedium: z.string(),
    fallbackMedium: z.string(),
    summary: z.string(),
  }),
  inbox: z.array(
    z.object({
      id: z.string(),
      medium: z.string(),
      toMasked: z.string(),
      subject: z.string().nullable(),
      text: z.string().nullable(),
      html: z.string().nullable(),
      template: z.string().nullable(),
      locale: z.string().nullable(),
      at: z.number(),
    }),
  ),
  receipts: z.array(
    z.object({
      id: z.string(),
      template: z.string(),
      toMasked: z.string(),
      medium: z.string(),
      locale: z.string().nullable(),
      localeChain: z.array(z.string()),
      status: z.string(),
      chain: z.string(),
      messageId: z.string().nullable(),
      at: z.number(),
      error: z.string().nullable(),
    }),
  ),
  suppression: z.array(
    z.object({
      subjectMasked: z.string(),
      medium: z.string(),
      reason: z.enum(["opted-out", "prior-bounce"]),
      at: z.number(),
    }),
  ),
});

export const ChannelPreviewIn = z.object({
  template: z.string().min(1),
  locale: z.string().optional(),
  profileLocale: z.string().optional(),
  acceptLanguage: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

export const ChannelPreviewOut = z.object({
  template: z.string(),
  locale: z.string(),
  localeChain: z.array(z.string()),
  dir: z.enum(["ltr", "rtl"]),
  subject: z.string().nullable(),
  text: z.string().nullable(),
  html: z.string().nullable(),
});

export const ChannelVerifyAuthIn = z.object({
  from: z.string().min(1),
});

export const ChannelVerifyAuthOut = z.object({
  domain: z.string(),
  spf: z.enum(["pass", "fail", "missing"]),
  dkim: z.enum(["pass", "fail", "missing"]),
  dmarc: z.enum(["pass", "fail", "missing"]),
  checkedAt: z.number(),
});

export const ChannelRevealIn = z.object({
  id: z.string().min(1),
});

export const ChannelRevealOut = z.object({
  ok: z.literal(true),
  id: z.string(),
  to: z.string(),
  at: z.string(),
});

export const ChannelSendTestIn = z.object({
  template: z.string().min(1),
  to: z.string().min(1),
  locale: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  confirmation: z.string().optional(),
  reason: z.string().optional(),
});

export const ChannelSendTestOut = z.object({
  ok: z.boolean(),
  messageId: z.string(),
  status: z.string(),
  chain: z.string(),
  at: z.string(),
});

export function createChannelsList(state: ConsoleState) {
  return flow("console.channel.list", {
    plane: "operator",
    do: async (_input, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.listChannels();
    },
  });
}

export function createChannelPreview(state: ConsoleState) {
  return flow("console.channel.preview", {
    plane: "operator",
    do: async (input: z.infer<typeof ChannelPreviewIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (
        state.manifest?.channels &&
        !(input.template in state.manifest.channels) &&
        !state.channelRuntime?.templates.has(input.template)
      ) {
        return fail("ChannelNotFound", { template: input.template });
      }
      return state.previewChannel(input);
    },
  });
}

export function createChannelVerifyAuth(state: ConsoleState) {
  return flow("console.channel.verifyAuth", {
    plane: "operator",
    do: async (input: z.infer<typeof ChannelVerifyAuthIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      return state.verifyChannelAuth(input.from);
    },
  });
}

export function createChannelReveal(state: ConsoleState) {
  return flow("console.channel.reveal", {
    plane: "operator",
    do: async (input: z.infer<typeof ChannelRevealIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      const revealed = await state.revealChannel(input.id);
      if (!revealed) {
        return fail("ChannelNotFound", { template: input.id });
      }
      fx.log.info("console.channel.reveal", {
        operatorId: fx.operator.id,
        id: revealed.id,
      });
      return {
        ok: true as const,
        id: revealed.id,
        to: revealed.to,
        at: isoAt(state.now()),
      };
    },
  });
}

export function createChannelSendTest(state: ConsoleState) {
  return flow("console.channel.sendTest", {
    plane: "operator",
    do: async (input: z.infer<typeof ChannelSendTestIn>, fx) => {
      if (!fx.operator.id) return fail("AuthFailed", {});
      if (state.production) {
        if (input.confirmation !== "SEND" || (input.reason?.trim().length ?? 0) < 3) {
          return fail("ConfirmRequired", {
            phrase: "SEND" as const,
            reason: "send test is a real external send — typed confirmation required",
          });
        }
      }
      if (!state.channelRuntime) {
        return fail("ChannelNotFound", { template: input.template });
      }
      if (
        !state.channelRuntime.templates.has(input.template) &&
        !(state.manifest?.channels && input.template in state.manifest.channels)
      ) {
        return fail("ChannelNotFound", { template: input.template });
      }
      try {
        const result = await state.sendChannelTest({
          template: input.template,
          to: input.to,
          locale: input.locale,
          data: input.data,
        });
        fx.log.info("console.channel.sendTest", {
          operatorId: fx.operator.id,
          template: input.template,
          messageId: result.messageId,
          ok: result.ok,
          reason: input.reason,
        });
        return {
          ...result,
          at: isoAt(state.now()),
        };
      } catch (err) {
        return fail("ChannelNotFound", {
          template: `${input.template}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
  });
}
