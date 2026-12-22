/**
 * The boot / ready board: element dots, Docker rows, claim note, bound surfaces.
 *
 * @module
 */

import type { ConsoleState } from "../../console/server/state.ts";
import {
  clearTerminalScreen,
  formatBootWarn,
  formatBoundSurfaces,
  formatClaimNote,
  formatDevBanner,
  formatDevHeroDetails,
  formatDevLogSeparator,
  formatStackSummary,
  termColorEnabled,
  type createAnchoredBoard,
  type DevStatus,
} from "../../term.ts";
import {
  formatHeroSystemLine,
  resolveDevRuntimeEnv,
  type buildDevHeroSnapshot,
  type resolveDevProfile,
} from "../hero-meta.ts";
import type { PendingStackSummary } from "./stack.ts";

/** Element snapshot of the hero. */
export type HeroSnapshot = ReturnType<typeof buildDevHeroSnapshot>;

/** What the board reads at paint time; watchers and surfaces write it. */
export interface DevBoardState {
  /** Hero AI status dot (yellow while model loads). */
  heroAiStatus: DevStatus | undefined;
  /** Latest compose ps -a statuses (service name → ●). */
  liveComposeHealth: Map<string, DevStatus>;
  /** Compose AI service name when `images.ai` is pinned — undefined for cloud AI. */
  readonly stackAiServiceName: string | undefined;
  readonly pendingStackSummary: PendingStackSummary | null;
  consoleState: ConsoleState | null;
  claimConsoleUrl: string | undefined;
}

/**
 * Build the board painter.
 *
 * @param args - Hero snapshot and the live state
 */
export function createBootBoardPainter(args: {
  readonly state: DevBoardState;
  readonly heroSnapshot: HeroSnapshot;
  readonly heroAiModel: string | undefined;
}) {
  const { state, heroSnapshot, heroAiModel } = args;
  const aiDriverLabel = (() => {
    const detail = heroSnapshot.elements.find((r) => r.element === "ai")?.detail ?? "—";
    if (detail === "—" || detail === "") return detail;
    return detail.split(" · ")[0] ?? detail;
  })();

  const worstStatus = (statuses: readonly (DevStatus | undefined)[]): DevStatus | undefined => {
    const present = statuses.filter((s): s is DevStatus => s !== undefined);
    if (present.length === 0) return undefined;
    if (present.includes("error")) return "error";
    if (present.includes("pending")) return "pending";
    if (present.includes("idle")) return "idle";
    return "ready";
  };

  const elementStatusFromHealth = (
    element: string,
    aiStatus: DevStatus | undefined,
  ): DevStatus | undefined => {
    const h = state.liveComposeHealth;
    if (h.size === 0) return element === "ai" ? aiStatus : undefined;
    const one = (name: string) => h.get(name);
    switch (element) {
      case "ai": {
        // Cloud / host AI has no compose service — ignore orphaned exited
        // containers left over after `images.ai` was removed.
        if (!state.stackAiServiceName) return aiStatus;
        const container = one(state.stackAiServiceName);
        if (container === "error") return "error";
        return aiStatus ?? container;
      }
      case "vault":
        return one("vault");
      case "signal":
      case "gate":
        return one("store-kv");
      case "channel":
        return one("channel-email");
      case "clock":
        return one("store-sql");
      case "store":
        return worstStatus([
          one("store-sql"),
          one("store-kv"),
          one("store-files"),
          one("store-index"),
        ]);
      default:
        return undefined;
    }
  };

  const paintBootBoard = (aiStatus: DevStatus | undefined) => {
    const aiSt = aiStatus ?? state.heroAiStatus;
    const elements = heroSnapshot.elements.map((row) => {
      const fromHealth = elementStatusFromHealth(row.element, aiSt);
      const st =
        fromHealth ?? row.status ?? (row.detail === "—" || row.detail === "" ? "idle" : "ready");
      if (row.element !== "ai") {
        return fromHealth ? { ...row, status: st } : row;
      }
      let detail = aiDriverLabel;
      if (detail !== "—" && heroAiModel) {
        const phase =
          st === "ready" || st === "idle"
            ? null
            : st === "error"
              ? state.stackAiServiceName &&
                state.liveComposeHealth.get(state.stackAiServiceName) === "error"
                ? "stopped"
                : "error"
              : "loading";
        detail = phase
          ? `${aiDriverLabel} · ${heroAiModel} · ${phase}`
          : `${aiDriverLabel} · ${heroAiModel}`;
      }
      return { ...row, status: st, detail };
    });
    const elementsBlock = formatDevHeroDetails({ elements });
    const stackBlock = state.pendingStackSummary
      ? formatStackSummary({
          project: state.pendingStackSummary.project,
          services: state.pendingStackSummary.services.map((svc) => {
            const fromHealth = svc.serviceName
              ? state.liveComposeHealth.get(svc.serviceName)
              : undefined;
            let status = fromHealth ?? svc.status ?? "pending";
            let detail = svc.detail;
            if (state.stackAiServiceName && svc.serviceName === state.stackAiServiceName) {
              if (fromHealth === "error") {
                status = "error";
                detail = heroAiModel ? `${heroAiModel} · stopped` : "stopped";
              } else if (aiSt !== undefined) {
                status = aiSt === "ready" && fromHealth === "pending" ? "pending" : aiSt;
                detail = !heroAiModel
                  ? detail
                  : status === "ready"
                    ? heroAiModel
                    : `${heroAiModel} · ${status === "error" ? "error" : "loading"}`;
              }
            }
            return { ...svc, status, ...(detail !== undefined ? { detail } : {}) };
          }),
          appDrivers: state.pendingStackSummary.appDrivers,
        })
      : "";
    const claim =
      state.consoleState && !state.consoleState.setupClosed
        ? formatClaimNote(state.consoleState.claim.code, termColorEnabled(), {
            ...(state.claimConsoleUrl !== undefined ? { consoleUrl: state.claimConsoleUrl } : {}),
          })
        : "";
    return `${elementsBlock}${stackBlock}${claim}`;
  };

  return paintBootBoard;
}

/**
 * Final board once every surface listens.
 *
 * @param args - Writer, board, notices and bound ports
 */
export function paintReadyChrome(args: {
  readonly write: (text: string) => void;
  readonly bootBoard: ReturnType<typeof createAnchoredBoard>;
  readonly paintBootBoard: (aiStatus: DevStatus | undefined) => string;
  readonly state: DevBoardState;
  readonly earlyProfile: ReturnType<typeof resolveDevProfile>;
  readonly okeVersion: string;
  readonly bootNotices: string[];
  readonly appPort: number;
  readonly consolePort: number;
  readonly mcpPort: number | null;
  readonly docsMcpPort: number | null;
}): void {
  const { write, bootBoard, paintBootBoard, state, earlyProfile, okeVersion, bootNotices } = args;
  const tty = process.stdout.isTTY === true;
  if (tty) {
    write(clearTerminalScreen());
    bootBoard.reset();
    write(
      formatDevBanner({
        profile: earlyProfile,
        runtimeEnv: resolveDevRuntimeEnv(earlyProfile),
        system: formatHeroSystemLine(),
        version: okeVersion,
        phase: "ready",
      }),
    );
  }
  bootBoard.paint(paintBootBoard(state.heroAiStatus));
  for (const notice of bootNotices) {
    write(formatBootWarn(notice));
  }
  bootNotices.length = 0;
  write(
    formatBoundSurfaces({
      appUrl: `http://127.0.0.1:${args.appPort}`,
      consoleUrl: `http://127.0.0.1:${args.consolePort}`,
      mcpUrl: args.mcpPort === null ? null : `http://127.0.0.1:${args.mcpPort}`,
      docsMcpUrl: args.docsMcpPort === null ? null : `http://127.0.0.1:${args.docsMcpPort}`,
    }),
  );
  write(formatDevLogSeparator());
}
