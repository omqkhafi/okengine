/**
 * Docker Compose stack of a dev session: derive, up, health, database roles.
 *
 * @module
 */

import { resolve } from "node:path";
import { resolveDriverId } from "../../config/index.ts";
import {
  DEFAULT_DOCKER_DIR,
  deriveInfrastructure,
  loadExistingStackControls,
  composeProjectName,
  downStack,
  loadExistingStackCredentials,
  postgresUrlPasswordRejected,
  resolveExtraPorts,
  stackAppSlug,
  stackInstanceId,
  writeDerivedFiles,
  writeStackCredentialsCache,
} from "../../docker/index.ts";
import {
  formatStatusLine,
  type BootProgress,
  type DevStatus,
  type StackSummaryService,
} from "../../term.ts";
import { loadOkeConfig, resolveImages } from "../load-config.ts";
import type { DevOptions } from "./types.ts";

/** Loaded `oke.config.ts`, or null. */
export type LoadedDevConfig = Awaited<ReturnType<typeof loadOkeConfig>>["config"] | null;

/** Docker ports printed under the Starting column. */
export interface PendingStackSummary {
  readonly project: string;
  readonly services: StackSummaryService[];
  readonly appDrivers: readonly string[];
}

/** A compose stack that is up — torn down on SIGINT / stop. */
export interface StartedStack {
  readonly files: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly aiServiceName?: string;
}

/**
 * Bring the compose stack up (or only derive it on a dry run).
 *
 * @param args - Session inputs
 * @returns `{ code }` when the session must end, otherwise the stack state
 */
export async function startDevStack(args: {
  readonly options: DevOptions;
  readonly cwd: string;
  readonly loadedConfig: LoadedDevConfig;
  readonly write: (text: string) => void;
  readonly bootProgress: BootProgress;
  readonly composeHealthRun: DevOptions["composeHealthRun"];
  readonly restoreWarn: () => void;
}) {
  const { options, cwd, write, bootProgress, composeHealthRun, restoreWarn } = args;
  let { loadedConfig } = args;
  let stackRoles: string[] | null = null;
  let composeFiles: string[] | null = null;
  let stackEnv: Record<string, string> | null = null;
  /** Set only after a successful `compose up` — torn down on SIGINT / stop. */
  let dockerStarted: StartedStack | null = null;
  let stackSqlDriver = "postgres";
  let stackKvDriver = "redis";
  /** Printed after the hero so Docker ports sit under the Starting column. */
  let pendingStackSummary: PendingStackSummary | null = null;
  /** Latest compose ps -a statuses (service name → ●). */
  let liveComposeHealth = new Map<string, DevStatus>();
  /** Compose AI service name when `images.ai` is pinned — undefined for cloud AI. */
  let stackAiServiceName: string | undefined;

  let images = options.images;
  if (!images) {
    if (!loadedConfig) {
      try {
        const loaded = await loadOkeConfig(cwd);
        loadedConfig = loaded.config;
        images = resolveImages(loaded.config);
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        restoreWarn();
        return { code: 1 };
      }
    } else {
      images = resolveImages(loadedConfig);
    }
  } else if (!loadedConfig) {
    try {
      loadedConfig = (await loadOkeConfig(cwd)).config;
    } catch (err) {
      loadedConfig = null;
      const msg = err instanceof Error ? err.message : String(err);
      if (!/no oke\.config\.ts found/i.test(msg)) {
        write(formatStatusLine(`oke.config.ts load skipped — ${msg}`));
      }
    }
  }
  if (Array.isArray(options.docker)) {
    const allow = new Set(options.docker);
    images = Object.fromEntries(Object.entries(images).filter(([role]) => allow.has(role)));
    stackRoles = [...allow];
  } else {
    stackRoles = Object.keys(images);
  }

  stackSqlDriver = resolveDriverId(loadedConfig?.drivers?.store?.sql, "prod") ?? "postgres";
  stackKvDriver = resolveDriverId(loadedConfig?.drivers?.store?.kv, "prod") ?? "redis";

  const composeDir = DEFAULT_DOCKER_DIR;
  const dockerOut = resolve(cwd, composeDir);
  const instanceId = stackInstanceId(cwd);
  const appSlug = stackAppSlug(cwd);
  const reusedCreds = options.credentials ?? (await loadExistingStackCredentials(cwd, stackRoles));
  const controls = await loadExistingStackControls(cwd);
  const derived = deriveInfrastructure({
    images,
    app: appSlug,
    prod: false,
    layout: "single",
    includeApp: false,
    composeDir,
    instanceId,
    ...(reusedCreds ? { credentials: reusedCreds } : {}),
    ...(controls ? { controls } : {}),
    host: "127.0.0.1",
  });
  // User-owned overrides — include only if the file already exists.
  composeFiles = [];
  for (const f of derived.composeFiles) {
    if (f === "compose.override.yml" || f === "docker-compose.override.yml") {
      if (await Bun.file(resolve(dockerOut, f)).exists()) composeFiles.push(f);
      continue;
    }
    composeFiles.push(f);
  }
  stackEnv = { ...derived.stackEnv };

  const roleLabel = (role: string): string => {
    if (role === "store.sql") return "postgres";
    if (role === "store.kv") return "redis";
    if (role === "store.files") return "files";
    if (role === "channel.email") return "mail";
    return role;
  };
  const extraLabel = (role: string, containerPort: number): string => {
    if (role === "channel.email" && containerPort === 8025) return "mail-ui";
    if (role === "store.files" && containerPort === 9001) return "files-ui";
    return `${roleLabel(role)}+${containerPort}`;
  };
  const appDrivers = [
    ...(stackRoles.includes("store.sql") ? [stackSqlDriver] : []),
    ...(stackRoles.includes("store.kv") ? [stackKvDriver] : []),
  ];
  const stackAiModel =
    stackEnv.OKE_AI_MODEL?.trim() || process.env.OKE_AI_MODEL?.trim() || undefined;
  pendingStackSummary = {
    project: `oke-${appSlug}`,
    services: derived.specs.flatMap((spec) => [
      {
        label: roleLabel(spec.role),
        hostPort: spec.hostPort,
        serviceName: spec.serviceName,
        status: "pending" as const,
        ...(spec.role === "ai" && stackAiModel ? { detail: stackAiModel } : {}),
      },
      ...resolveExtraPorts(spec, { images, instanceId }).map((p) => ({
        label: extraLabel(spec.role, p.containerPort),
        hostPort: p.hostPort,
        serviceName: spec.serviceName,
        status: "pending" as const,
      })),
    ]),
    appDrivers,
  };

  if (!options.dryRun) {
    try {
      await writeDerivedFiles(derived, dockerOut, {
        writeStackEnv: true,
      });
      const up =
        options.composeUp ??
        (async (files, dir) => {
          const {
            runComposeUp,
            formatComposeUpEventMessage,
            composeUpPhaseStatus,
            shortenComposeTarget,
          } = await import("../../docker/compose-up.ts");
          await runComposeUp({
            files,
            cwd: dir,
            env: stackEnv!,
            onEvent: (event) => {
              const message = formatComposeUpEventMessage(event);
              if (!message) return;
              const status = event.phase ? composeUpPhaseStatus(event.phase) : ("pending" as const);
              const perService =
                event.target &&
                event.phase &&
                event.phase !== "other" &&
                (event.kind === undefined ||
                  event.kind === "container" ||
                  event.kind === "image" ||
                  event.kind === "service");
              if (perService && event.target) {
                const key = `compose:${shortenComposeTarget(event.target)}`;
                bootProgress.set(key, formatStatusLine(message, undefined, status));
                return;
              }
              // Download / network / misc — one activity row so pulls never look frozen.
              bootProgress.set(
                "compose:activity",
                formatStatusLine(message, undefined, status === "error" ? "error" : "pending"),
              );
            },
          });
        });
      bootProgress.set("compose", formatStatusLine("docker compose up…", undefined, "pending"));
      // Compose files live under docker/; cwd for compose is that directory.
      await up(composeFiles, dockerOut);
      bootProgress.set("compose", formatStatusLine("docker compose up", undefined, "ready"));
      // Remember for SIGINT / terminal close — `stop` keeps volumes (not `down -v`).
      dockerStarted = {
        files: composeFiles,
        cwd: dockerOut,
        env: { ...stackEnv! },
        aiServiceName: derived.specs.find((s) => s.role === "ai")?.serviceName,
      };

      // Stream compose health until infra is up (AI may stay pending — model load).
      const aiServiceName = derived.specs.find((s) => s.role === "ai")?.serviceName;
      stackAiServiceName = aiServiceName;
      const labelForService = (serviceName: string): string => {
        const spec = derived.specs.find((s) => s.serviceName === serviceName);
        return spec ? roleLabel(spec.role) : serviceName;
      };
      const onHealthUpdate = (service: string, status: DevStatus) => {
        const label = labelForService(service);
        const text =
          status === "ready"
            ? `${label} ready`
            : status === "error"
              ? `${label} unhealthy`
              : `${label} starting…`;
        bootProgress.set(`svc:${service}`, formatStatusLine(text, undefined, status));
      };
      const healthByService = options.composeHealth
        ? await options.composeHealth({
            files: composeFiles,
            cwd: dockerOut,
            env: dockerStarted.env,
            onUpdate: onHealthUpdate,
          })
        : await (
            await import("../../docker/compose-health.ts")
          ).watchComposeHealth({
            files: composeFiles,
            cwd: dockerOut,
            env: dockerStarted.env,
            run: composeHealthRun,
            // Postgres init + PgDog health can exceed 20s on a cold volume.
            timeoutMs: 90_000,
            isDone: (map) => {
              // Empty ps (compose just-created / injectable gap): do not spin forever.
              if (map.size === 0) return true;
              return [...map.entries()].every(
                ([name, s]) => name === aiServiceName || s === "ready" || s === "error",
              );
            },
            onUpdate: onHealthUpdate,
          });
      liveComposeHealth = healthByService;
      if (pendingStackSummary) {
        pendingStackSummary = {
          ...pendingStackSummary,
          services: pendingStackSummary.services.map((svc) => ({
            ...svc,
            status: svc.serviceName
              ? (healthByService.get(svc.serviceName) ?? svc.status ?? "pending")
              : (svc.status ?? "pending"),
          })),
        };
      }

      await writeStackCredentialsCache(instanceId, stackEnv!);
      const dbUrl = stackEnv?.DATABASE_URL ?? stackEnv?.OKE_STORE_SQL_URL;
      if (dbUrl && (await postgresUrlPasswordRejected(dbUrl))) {
        bootProgress.set(
          "compose",
          formatStatusLine(
            "Postgres password mismatch — resetting this project's Docker volumes",
            undefined,
            "pending",
          ),
        );
        await downStack(composeProjectName(cwd));
        await up(composeFiles, dockerOut);
        const healthAfterReset = options.composeHealth
          ? await options.composeHealth({
              files: composeFiles,
              cwd: dockerOut,
              env: dockerStarted.env,
              onUpdate: onHealthUpdate,
            })
          : await (
              await import("../../docker/compose-health.ts")
            ).watchComposeHealth({
              files: composeFiles,
              cwd: dockerOut,
              env: dockerStarted.env,
              run: composeHealthRun,
              timeoutMs: 90_000,
              isDone: (map) => {
                if (map.size === 0) return true;
                return [...map.entries()].every(
                  ([name, s]) => name === aiServiceName || s === "ready" || s === "error",
                );
              },
              onUpdate: onHealthUpdate,
            });
        liveComposeHealth = healthAfterReset;
        if (pendingStackSummary) {
          pendingStackSummary = {
            ...pendingStackSummary,
            services: pendingStackSummary.services.map((svc) => ({
              ...svc,
              status: svc.serviceName
                ? (healthAfterReset.get(svc.serviceName) ?? svc.status ?? "pending")
                : (svc.status ?? "pending"),
            })),
          };
        }
        bootProgress.set("compose", formatStatusLine("docker compose up", undefined, "ready"));
      }

      // Three database roles (`oke_migrate`, `oke_app`, `oke_console`) on the local
      // database: idempotent, so a project that never ran SQL by hand just works.
      if (stackEnv.OKE_STORE_SQL_URL !== undefined || stackEnv.DATABASE_URL !== undefined) {
        const provision =
          options.provisionRoles ??
          (await import("../okmodel/roles.ts")).provisionDevRolesIntoStack;
        const roles = await provision({ cwd, stackEnv });
        bootProgress.set(
          "roles",
          roles.ok
            ? formatStatusLine(
                "database roles oke_migrate · oke_app · oke_console",
                undefined,
                "ready",
              )
            : formatStatusLine(
                `database roles not provisioned — ${roles.reason}`,
                undefined,
                "error",
              ),
        );
      }

      // Compose no longer ships local AI recipes — BYO `OKE_AI_URL` watch
      // is armed below after stackEnv / process.env are known.
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(msg);
      console.error("oke dev: Docker Compose failed — fix compose and retry");
      restoreWarn();
      return { code: 1 };
    }
  }

  return {
    loadedConfig,
    stackRoles,
    composeFiles,
    stackEnv,
    dockerStarted,
    stackSqlDriver,
    stackKvDriver,
    pendingStackSummary,
    liveComposeHealth,
    stackAiServiceName,
  };
}
