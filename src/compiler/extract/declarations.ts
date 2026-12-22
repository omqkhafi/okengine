/**
 * Manifest entries for element declaration calls.
 *
 * @module
 */

import {
  AI_NATIVE_DRIVER_IDS,
  formatAiProviderTier2Warn,
  getAiProviderEntry,
} from "../../elements/ai/providers.ts";
import type {
  AiModel,
  AiPrompt,
  Channel,
  ChannelMedium,
  Journey,
  RateStrategy,
  Signal,
  SignalDelivery,
} from "../../manifest/types.ts";
import {
  identifierName,
  resolveCallTarget,
  stringArg,
  type AstNode,
  type CallExpression,
} from "../effects-infer.ts";
import type { ProjectScope } from "./types.ts";
import {
  enclosingConstName,
  objectArg,
  stringProp,
  boolProp,
  unwrapTsExpr,
  numberProp,
  stringArrayProp,
  objectProp,
  arrayProp,
} from "./ast.ts";
import { attachSchemaOption, isModelSchemaOption, collectSchemaTable } from "./schema-tables.ts";
import {
  recordClockDecl,
  clockHelperOptsFromAst,
  cronExpressionFromFieldsAst,
  cronFromPresetHelper,
} from "./clock.ts";
import { collectAgent, collectMcpServer, collectConfig } from "./ai-config.ts";
import { collectDecider, collectDecision } from "./decisions.ts";

const CHANNEL_MEDIUM_METHODS = new Set(["email", "sms", "whatsapp", "push"]);

export function visitDeclarationCall(
  call: CallExpression,
  program: AstNode,
  scope: ProjectScope,
  filePath: string,
): void {
  const callee = call.callee;

  // store.sql("name") / store.kv(...) / …
  if (callee.type === "MemberExpression") {
    const member = callee as AstNode & {
      object: AstNode;
      property: AstNode;
    };
    const obj = identifierName(member.object);
    const prop = identifierName(member.property);

    if (obj === "store" && prop) {
      const facets = ["sql", "kv", "files", "index"] as const;
      if ((facets as readonly string[]).includes(prop)) {
        const facet = prop as (typeof facets)[number];
        const storeName = stringArg(call.arguments[0]) ?? "store";
        const ref = `${facet}:${storeName}` as const;
        const bindingName = enclosingConstName(call, program);
        const storeOpts = objectArg(call.arguments[1]);
        const description = stringProp(storeOpts, "description");
        scope.stores[storeName] = scope.stores[storeName] ?? { facet };
        const storeEntry = scope.stores[storeName]!;
        if (description) {
          storeEntry.description = description;
        }
        if (facet === "sql") {
          attachSchemaOption(call.arguments[1], storeEntry, scope, storeName, filePath);
        } else if (facet === "kv") {
          const namespaces = new Set(storeEntry.namespaces ?? []);
          namespaces.add(storeName);
          storeEntry.namespaces = [...namespaces].sort();
          if (boolProp(storeOpts, "durable")) storeEntry.durable = true;
          if (boolProp(storeOpts, "tenantScoped") === false) storeEntry.tenantScoped = false;
          else if (boolProp(storeOpts, "tenantScoped") === true) storeEntry.tenantScoped = true;
        } else if (facet === "files") {
          const buckets = new Set(storeEntry.buckets ?? []);
          buckets.add(storeName);
          storeEntry.buckets = [...buckets].sort();
        } else {
          const indexes = new Set(storeEntry.indexes ?? []);
          indexes.add(storeName);
          storeEntry.indexes = [...indexes].sort();
        }
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "store",
            ref,
            facet,
            ...(facet === "sql" && isModelSchemaOption(call.arguments[1])
              ? { model: true as const }
              : {}),
          });
        }
      }
    }

    // store.schema.table("notes", { … })
    if (prop === "table" && member.object.type === "MemberExpression") {
      const inner = member.object as AstNode & {
        object: AstNode;
        property: AstNode;
      };
      if (identifierName(inner.object) === "store" && identifierName(inner.property) === "schema") {
        collectSchemaTable(call, program, scope);
      }
    }

    if (obj === "clock" && prop === "perTenant") {
      const name = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (name) {
        recordClockDecl(scope, program, call, name, {
          ...(stringProp(opts, "every") ? { every: stringProp(opts, "every") } : {}),
          ...(stringProp(opts, "cron") ? { cron: stringProp(opts, "cron") } : {}),
          ...(boolProp(opts, "overridable") !== undefined
            ? { overridable: boolProp(opts, "overridable") }
            : {}),
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          perTenant: true,
        });
      }
    }

    // clock.every("name", "30s", opts?)
    if (obj === "clock" && prop === "every") {
      const name = stringArg(call.arguments[0]);
      const duration = stringArg(call.arguments[1]);
      const opts = objectArg(call.arguments[2]);
      if (name && duration) {
        recordClockDecl(scope, program, call, name, {
          every: duration,
          ...clockHelperOptsFromAst(opts),
        });
      }
    }

    // clock.cron("name", "0 6 * * *" | fields, opts?)
    if (obj === "clock" && prop === "cron") {
      const name = stringArg(call.arguments[0]);
      if (name) {
        const expr = stringArg(call.arguments[1]);
        const fieldsObj = objectArg(call.arguments[1]);
        if (expr) {
          recordClockDecl(scope, program, call, name, {
            cron: expr,
            ...clockHelperOptsFromAst(objectArg(call.arguments[2])),
          });
        } else if (fieldsObj) {
          const built = cronExpressionFromFieldsAst(fieldsObj);
          if (built) {
            recordClockDecl(scope, program, call, name, {
              cron: built,
              ...clockHelperOptsFromAst(fieldsObj),
            });
          }
        }
      }
    }

    // clock.daily / hourly / weekly / monthly
    if (
      obj === "clock" &&
      (prop === "daily" || prop === "hourly" || prop === "weekly" || prop === "monthly")
    ) {
      const name = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (name) {
        const cron = cronFromPresetHelper(prop, opts);
        if (cron) {
          recordClockDecl(scope, program, call, name, {
            cron,
            ...clockHelperOptsFromAst(opts),
          });
        }
      }
    }

    if (obj === "gate" && prop === "policy") {
      const policyName = stringArg(call.arguments[0]);
      if (policyName) {
        const opts = objectArg(call.arguments[1]);
        const description = stringProp(opts, "description");
        scope.gates[policyName] = {
          kind: "policy",
          roles: [policyName],
          ...(description ? { description } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.gateIds.set(bindingName, policyName);
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: policyName,
          });
        }
      }
    }

    if (obj === "gate" && prop === "scope") {
      const scopeName = stringArg(call.arguments[0]);
      if (scopeName) {
        scope.gates[scopeName] = {
          kind: "policy",
          roles: [scopeName],
          scopes: [scopeName],
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.gateIds.set(bindingName, scopeName);
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: scopeName,
          });
        }
      }
    }

    if (obj === "gate" && prop === "all") {
      const members = call.arguments
        .map((arg) => identifierName(unwrapTsExpr(arg)))
        .filter((id): id is string => Boolean(id));
      const bindingName = enclosingConstName(call, program);
      if (bindingName && members.length > 0) {
        scope.gateAllIds.set(bindingName, members);
        scope.gateAllDecls.add(bindingName);
      }
    }

    if (obj === "gate" && prop === "rate") {
      const opts = objectArg(call.arguments[0]);
      const strategy = (stringProp(opts, "strategy") ?? "sliding-window-counter") as RateStrategy;
      const max = numberProp(opts, "max");
      const per = stringProp(opts, "per");
      const keyBy = stringProp(opts, "keyBy");
      const description = stringProp(opts, "description");
      if (max !== undefined && per) {
        const expr = `rate:${strategy}:${max}/${per}`;
        const bindingName = enclosingConstName(call, program);
        const rateGate = {
          kind: "rate" as const,
          strategy,
          max,
          per,
          ...(keyBy ? { keyBy } : {}),
          ...(description ? { description } : {}),
        };
        if (bindingName) {
          scope.gates[bindingName] = rateGate;
          scope.gateIds.set(bindingName, expr);
        } else {
          scope.gates[expr] = rateGate;
        }
      }
    }

    // channel.email(…) / .sms(…) / .whatsapp(…) / .push(…) — medium binder,
    // usually held in a local const and called later as `mail.template(…)`.
    if (obj === "channel" && prop && CHANNEL_MEDIUM_METHODS.has(prop)) {
      const bindingName = enclosingConstName(call, program);
      if (bindingName) {
        scope.channelMediumBindings.set(bindingName, prop as ChannelMedium);
      }
    }

    const boundMedium = obj ? scope.channelMediumBindings.get(obj) : undefined;
    if ((obj === "channel" && prop === "template") || (prop === "template" && boundMedium)) {
      const templateName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (templateName) {
        const medium = stringProp(opts, "medium");
        const locales = stringArrayProp(opts, "locales");
        const description = stringProp(opts, "description");
        scope.channels[templateName] = {
          ...(medium
            ? { medium: medium as Channel["medium"] }
            : { medium: boundMedium ?? "email" }),
          ...(locales ? { locales } : {}),
          ...(description ? { description } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "template",
            ref: templateName,
          });
        }
      }
    }

    if (obj === "ai" && prop === "model") {
      const modelName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (modelName) {
        const provider = stringProp(opts, "provider");
        const driverId = stringProp(opts, "driverId");
        const baseUrl = stringProp(opts, "baseUrl");
        const model: AiModel = {
          ...(provider ? { provider } : {}),
          ...(stringProp(opts, "tier") ? { tier: stringProp(opts, "tier") } : {}),
          ...(driverId ? { driverId } : {}),
        };
        scope.ai.models = scope.ai.models ?? {};
        scope.ai.models[modelName] = model;
        // Limited OpenAI-compat caveat — same honesty as declare-time warn.
        if (provider && !baseUrl && !(driverId && AI_NATIVE_DRIVER_IDS.has(driverId))) {
          const entry = getAiProviderEntry(provider);
          if (entry?.tier === 2 && entry.caveat) {
            console.warn(formatAiProviderTier2Warn(provider, entry.caveat, "[oke extract] warn"));
          }
        }
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "unknown",
            ref: modelName,
          });
        }
      }
    }

    if (obj === "ai" && prop === "agent") {
      collectAgent(call, program, scope);
    }

    if (obj === "ai" && prop === "decider") {
      collectDecider(call, program, scope);
    }

    if (obj === "ai" && prop === "decision") {
      collectDecision(call, program, scope);
    }

    if (obj === "ai" && prop === "mcpServer") {
      collectMcpServer(call, program, scope);
    }

    if (prop === "tool" && obj) {
      const toolName = stringArg(call.arguments[0]);
      const server = scope.bindings.get(obj);
      if (server?.kind === "mcp-server" && toolName) {
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "mcp-tool",
            ref: `mcp:${server.ref}/${toolName}`,
          });
        }
      }
    }

    if (obj === "ai" && prop === "embed") {
      const embedName = stringArg(call.arguments[0]);
      if (embedName) {
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "embed",
            ref: embedName,
            facet: "index",
          });
        }
      }
    }

    // model.prompt("ticket-triage", { version, evals, budget, via, timeout })
    if (prop === "prompt") {
      const promptName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (promptName) {
        const version = numberProp(opts, "version");
        const evals = stringProp(opts, "evals");
        const budgetObj = objectProp(opts, "budget");
        const via = stringArrayProp(opts, "via");
        const timeoutStr = stringProp(opts, "timeout");
        const timeoutNum = numberProp(opts, "timeout");
        const timeout = timeoutStr ?? timeoutNum;
        const prompt: AiPrompt = {
          ...(version !== undefined ? { version } : {}),
          ...(evals ? { evals } : {}),
          ...(budgetObj
            ? {
                budget: {
                  ...(numberProp(budgetObj, "maxCostPerCall") !== undefined
                    ? {
                        maxCostPerCall: numberProp(budgetObj, "maxCostPerCall"),
                      }
                    : {}),
                  ...(numberProp(budgetObj, "maxCostPerRun") !== undefined
                    ? {
                        maxCostPerRun: numberProp(budgetObj, "maxCostPerRun"),
                      }
                    : {}),
                },
              }
            : {}),
          ...(via && via.length > 0 ? { via } : {}),
          ...(timeout !== undefined ? { timeout } : {}),
          ...(numberProp(opts, "repair") === 1 ? { repair: 1 as const } : {}),
        };
        scope.ai.prompts = scope.ai.prompts ?? {};
        scope.ai.prompts[promptName] = prompt;
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "prompt",
            ref: promptName,
            version,
          });
        }
      }
    }

    if (obj === "vault" && (prop === "secret" || prop === "define" || prop === "config")) {
      const secretName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (secretName) {
        scope.vault[secretName] = {
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          ...(stringProp(opts, "rotate") ? { rotate: stringProp(opts, "rotate") } : {}),
          ...(prop === "config" ? { sensitive: false } : {}),
          ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
          ...(boolProp(opts, "perTenant") === false ? { perTenant: false } : {}),
        };
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "secret",
            ref: secretName,
          });
        }
      }
    }

    // signal.once("name", opts?) / .broadcast / .live
    if (obj === "signal" && (prop === "once" || prop === "broadcast" || prop === "live")) {
      const signalName = stringArg(call.arguments[0]);
      const opts = objectArg(call.arguments[1]);
      if (signalName) {
        const delivery = prop as SignalDelivery;
        const retentionObj = objectProp(opts, "retention");
        const maxAge = retentionObj ? stringProp(retentionObj, "maxAge") : undefined;
        const maxCount = retentionObj ? numberProp(retentionObj, "maxCount") : undefined;
        const retention =
          maxAge !== undefined || maxCount !== undefined
            ? {
                ...(maxAge !== undefined ? { maxAge } : {}),
                ...(maxCount !== undefined ? { maxCount } : {}),
              }
            : undefined;
        const signal: Signal = {
          delivery,
          ...(stringProp(opts, "description")
            ? { description: stringProp(opts, "description") }
            : {}),
          ...(numberProp(opts, "retries") !== undefined
            ? { retries: numberProp(opts, "retries") }
            : {}),
          ...(boolProp(opts, "deadLetter") !== undefined
            ? { deadLetter: boolProp(opts, "deadLetter") }
            : {}),
          ...(retention !== undefined ? { retention } : {}),
          ...(stringArrayProp(opts, "grants") !== undefined
            ? { grants: stringArrayProp(opts, "grants") }
            : {}),
        };
        scope.signals[signalName] = signal;
        const bindingName = enclosingConstName(call, program);
        if (bindingName) {
          scope.bindings.set(bindingName, {
            kind: "signal",
            ref: signalName,
          });
        }
      }
    }
  }

  // clock.every("10m") / clock("expire-holds", { every, overridable })
  if (identifierName(callee) === "clock") {
    const name = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (name && opts) {
      recordClockDecl(scope, program, call, name, {
        ...(stringProp(opts, "every") ? { every: stringProp(opts, "every") } : {}),
        ...(stringProp(opts, "cron") ? { cron: stringProp(opts, "cron") } : {}),
        ...(boolProp(opts, "overridable") !== undefined
          ? { overridable: boolProp(opts, "overridable") }
          : {}),
        ...(stringProp(opts, "description")
          ? { description: stringProp(opts, "description") }
          : {}),
        ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
        ...(stringArrayProp(opts, "grants") !== undefined
          ? { grants: stringArrayProp(opts, "grants") }
          : {}),
      });
    }
  }

  // journey("book-a-flight", { slo, composes, path })
  if (identifierName(callee) === "journey") {
    const name = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (name && opts) {
      const sloObj = objectProp(opts, "slo");
      const pathArr = arrayProp(opts, "path");
      const flows = pathArr
        ?.map((el) => {
          const id = identifierName(el);
          if (!id) return stringArg(el);
          return scope.flowExports.get(id) ?? scope.bindings.get(id)?.ref ?? id;
        })
        .filter((x): x is string => typeof x === "string");
      const journey: Journey = {
        ...(sloObj
          ? {
              slo: {
                ...(stringProp(sloObj, "availability")
                  ? { availability: stringProp(sloObj, "availability") }
                  : {}),
              },
            }
          : {}),
        ...(stringProp(opts, "composes") ? { composes: stringProp(opts, "composes") } : {}),
        ...(flows && flows.length > 0 ? { flows } : {}),
      };
      scope.journeys[name] = journey;
    }
  }

  // defineConfig({ drivers, tenancy, i18n, topology, images })
  if (identifierName(callee) === "defineConfig") {
    collectConfig(objectArg(call.arguments[0]), scope);
  }

  // vault("STRIPE_KEY", { … }) — bare call form
  if (identifierName(callee) === "vault") {
    const secretName = stringArg(call.arguments[0]);
    const opts = objectArg(call.arguments[1]);
    if (secretName) {
      scope.vault[secretName] = {
        ...(stringProp(opts, "description")
          ? { description: stringProp(opts, "description") }
          : {}),
        ...(stringProp(opts, "rotate") ? { rotate: stringProp(opts, "rotate") } : {}),
        ...(boolProp(opts, "perTenant") === true ? { perTenant: true } : {}),
        ...(boolProp(opts, "perTenant") === false ? { perTenant: false } : {}),
      };
      const bindingName = enclosingConstName(call, program);
      if (bindingName) {
        scope.bindings.set(bindingName, { kind: "secret", ref: secretName });
      }
    }
  }
}

export function agentToolEntry(
  el: AstNode,
  scope: ProjectScope,
): { name: string; approval: boolean } | undefined {
  if (el.type === "ObjectExpression") {
    const nameNode = objectProp(el, "name");
    const raw =
      (nameNode ? resolveCallTarget(nameNode, scope.bindings) : undefined) ??
      stringArg(nameNode) ??
      identifierName(nameNode);
    if (!raw) return undefined;
    const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
    const approvalNode = objectProp(el, "approval");
    return {
      name,
      approval: approvalNode !== undefined && boolProp(el, "approval") !== false,
    };
  }
  const resolved = resolveCallTarget(el, scope.bindings);
  const raw = resolved ?? identifierName(el) ?? stringArg(el);
  if (!raw) return undefined;
  const name = scope.flowExports.get(raw) ?? scope.bindings.get(raw)?.ref ?? raw;
  return { name, approval: false };
}
