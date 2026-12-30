/**
 * Model clients, wire ids and tool definitions for one AI runtime.
 *
 * @module
 */

import type { AiModelClient, AiToolDef } from "../../../drivers/ai-types.ts";
import { mcpModelToolName, parseMcpToolRef } from "../../../manifest/mcp-ref.ts";
import { openOnce, type OpenOnce } from "../../../shared/open-once.ts";
import type { AiModelDecl } from "../declare.ts";
import type { McpClient } from "../mcp-client.ts";
import type { AiModelAccess } from "./context.ts";
import type { AgentToolEffect, CreateAiRuntimeOptions } from "./types.ts";

/**
 * Bind model and tool lookups to one runtime.
 *
 * @param options - Runtime options
 * @param models - Declared models by name
 * @param mcpClient - MCP client for listed tools
 */
export function createModelAccess(
  options: CreateAiRuntimeOptions,
  models: ReadonlyMap<string, AiModelDecl>,
  mcpClient: McpClient,
): AiModelAccess {
  const clients = new Map<string, AiModelClient>(Object.entries(options.clients ?? {}));
  const opening = new Map<string, OpenOnce<AiModelClient>>();

  async function clientFor(name: string): Promise<AiModelClient> {
    const existing = clients.get(name);
    if (existing) return existing;
    let slot = opening.get(name);
    if (!slot) {
      slot = openOnce(() => openClient(name));
      opening.set(name, slot);
    }
    return slot.open();
  }

  async function openClient(name: string): Promise<AiModelClient> {
    const model = models.get(name);
    const driver =
      (model?.driverId !== undefined ? options.drivers?.[model.driverId] : undefined) ??
      options.defaultDriver;
    if (!driver) {
      throw new Error(
        model?.driverId
          ? `ai: no driver "${model.driverId}" for model "${name}" and no defaultDriver`
          : `ai: no client for model "${name}" and no defaultDriver`,
      );
    }
    const externalOpen = aiOpenExternal(model);
    const opened = await driver.open({
      model: model?.model ?? name,
      ...(model?.baseUrl !== undefined ? { baseUrl: model.baseUrl } : {}),
      ...(model?.apiKey !== undefined ? { apiKey: model.apiKey } : {}),
      ...(externalOpen !== undefined ? { external: externalOpen } : {}),
    });
    clients.set(name, opened);
    return opened;
  }

  /**
   * Declare-time egress classification for a model binding (never hostname regex).
   *
   * @param model - Model declaration
   */
  function aiOpenExternal(
    model: AiModelDecl | undefined,
  ): { kind: "third-party" | "infrastructure"; provider?: string } | undefined {
    if (!model) return undefined;
    const provider = model.provider?.toLowerCase();
    if (model.driverId === "mock" || provider === "mock") return undefined;
    if (provider === "local") {
      return { kind: "infrastructure", provider: "local" };
    }
    if (model.driverId === "anthropic") {
      return { kind: "third-party", provider: provider ?? "anthropic" };
    }
    return {
      kind: "third-party",
      ...(provider !== undefined ? { provider } : {}),
    };
  }

  /** Wire model id for a logical binding (never send the binding name to providers). */
  function wireModel(logicalName: string, client: AiModelClient): string {
    return models.get(logicalName)?.model ?? client.model;
  }

  function effectsFor(tool: string): readonly AgentToolEffect[] {
    return options.effectsForFlow?.(tool) ?? [];
  }

  async function toolDefsFor(toolNames: readonly string[]): Promise<AiToolDef[]> {
    const defs: AiToolDef[] = [];
    for (const name of toolNames) {
      const mcp = parseMcpToolRef(name);
      if (mcp) {
        const listed = await mcpClient.listedTool(mcp);
        defs.push({
          name: mcpModelToolName(mcp.server, mcp.tool),
          description: listed?.description ?? `MCP tool: ${mcp.server}/${mcp.tool}`,
          parameters: listed?.inputSchema ?? { type: "object", properties: {} },
        });
        continue;
      }
      defs.push({
        name,
        description: `Flow tool: ${name}`,
        parameters: options.toolSchemaForFlow?.(name) ?? { type: "object", properties: {} },
      });
    }
    return defs;
  }

  return { clientFor, wireModel, effectsFor, toolDefsFor };
}
