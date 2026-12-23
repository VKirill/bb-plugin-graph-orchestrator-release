import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { hostContract } from "@/src/contracts/host";
import type {
  InspectProjectRulesHostInput,
  InspectProjectRulesHostOutput,
  InspectRepoGroundingHostInput,
  InspectRepoGroundingHostOutput,
  WritePmPlanningArtifactsHostInput,
  WritePmPlanningArtifactsHostOutput,
} from "@/src/contracts/pm-schemas";
import type { FindConnectedHostInput, FindConnectedHostOutput, LocateSectionsHostInput, LocateSectionsHostOutput } from "@/src/contracts/section-schemas";
import { computeGitBlobShasOnHost } from "@/src/modules/memory-hub/server/host";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { sectionPlaceOf } from "@/src/shared/repository-around";
import { inspectProjectRulesOnHost } from "./project-rules-host-repo";
import {
  findConnectedOnHost,
  inspectRepoGroundingOnHost,
  writePmPlanningArtifactsOnHost,
} from "./repo-grounding-host-repo";

/** A machine that needs longer for a few small files is away. */
const SMALL_LOOK_MS = 10_000;

export interface PmHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PmArtifactExistsInput {
  workspaceRoot: string;
  relPath: string;
}

export interface PmHostCaller {
  /** Asks a machine which sections folders belong to. */
  locateSections(input: LocateSectionsHostInput, options: PmHostCallOptions): Promise<LocateSectionsHostOutput>;
  /** Asks a machine which of its folders are set up. */
  findConnected(input: FindConnectedHostInput, options: PmHostCallOptions): Promise<FindConnectedHostOutput>;
  inspectRepoGrounding(
    input: InspectRepoGroundingHostInput,
    options: PmHostCallOptions,
  ): Promise<InspectRepoGroundingHostOutput>;
  inspectProjectRules(
    input: InspectProjectRulesHostInput,
    options: PmHostCallOptions,
  ): Promise<InspectProjectRulesHostOutput>;
  writePmPlanningArtifacts(
    input: WritePmPlanningArtifactsHostInput,
    options: PmHostCallOptions,
  ): Promise<WritePmPlanningArtifactsHostOutput>;
  checkArtifactExistsOnHost(
    input: PmArtifactExistsInput,
    options: PmHostCallOptions,
  ): Promise<boolean>;
}

export interface PmHostClientRepoOptions {
  logger?: StructuredLogger;
  defaultTimeoutMs?: number;
  allowLocalHostFallback?: boolean;
}

function resolveAllowLocalHostFallback(explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const rawEnv = process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"]?.trim().toLowerCase();
  if (rawEnv === "1" || rawEnv === "true") {
    return true;
  }
  if (rawEnv === "0" || rawEnv === "false") {
    return false;
  }
  return process.env["NODE_ENV"] === "test" || Boolean(process.env["VITEST"]);
}

export function createPmHostClientRepo(
  bb: BbPluginApi,
  options?: PmHostClientRepoOptions,
): PmHostCaller {
  const logger = options?.logger ?? createLogger("PmHostClientRepo");
  const client: ExperimentalHostClient<typeof hostContract> = bb.hosts.experimental_client({
    contract: hostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: PmHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local PM host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local PM host fallback rejected because it is disabled", {
      method,
      hostId: "local",
    });
    return new Error(
      "Local host fallback is disabled; pass an enrolled BB hostId or set GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST=1",
    );
  }

  async function withCallLogging<T>(method: string, hostId: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      logger.debug("call", "PM host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "PM host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  /** Reads a few small files, here or on the machine that was named. */
  function smallLook<T>(
    method: string, callOptions: PmHostCallOptions, here: () => T, there: (call: { hostId: string; signal?: AbortSignal; timeoutMs: number }) => Promise<T>,
  ): Promise<T> {
    const { hostId, signal } = callOptions;
    if (hostId === "local") {
      const denied = ensureLocalHostAllowed(method);
      return denied === null ? Promise.resolve(here()) : Promise.reject(denied);
    }
    return withCallLogging(method, hostId, () => there({ hostId, ...(signal === undefined ? {} : { signal }), timeoutMs: resolveTimeoutMs(callOptions) ?? SMALL_LOOK_MS }));
  }

  async function computeArtifactExistsLocally(
    input: PmArtifactExistsInput,
    callOptions: PmHostCallOptions,
  ): Promise<boolean> {
    const denied = ensureLocalHostAllowed("checkArtifactExistsOnHost");
    if (denied !== null) {
      throw denied;
    }
    callOptions.signal?.throwIfAborted();
    const result = computeGitBlobShasOnHost({
      workspaceRoot: input.workspaceRoot,
      paths: [input.relPath],
    }, { logger });
    return typeof result.shas[input.relPath] === "string";
  }

  return {
    locateSections: (input, callOptions) => smallLook("locateSections", callOptions,
      () => ({ sections: input.folders.map(sectionPlaceOf) }), (call) => client.call("locateSections", input, call)),
    findConnected: (input, callOptions) => smallLook("findConnected", callOptions,
      () => findConnectedOnHost(input), (call) => client.call("findConnected", input, call)),

    inspectRepoGrounding(
      input: InspectRepoGroundingHostInput,
      callOptions: PmHostCallOptions,
    ): Promise<InspectRepoGroundingHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("inspectRepoGrounding");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return inspectRepoGroundingOnHost(input);
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("inspectRepoGrounding", callOptions.hostId, () =>
        client.call("inspectRepoGrounding", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    inspectProjectRules(
      input: InspectProjectRulesHostInput,
      callOptions: PmHostCallOptions,
    ): Promise<InspectProjectRulesHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("inspectProjectRules");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        return inspectProjectRulesOnHost(input, { signal: callOptions.signal });
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("inspectProjectRules", callOptions.hostId, () =>
        client.call("inspectProjectRules", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    writePmPlanningArtifacts(
      input: WritePmPlanningArtifactsHostInput,
      callOptions: PmHostCallOptions,
    ): Promise<WritePmPlanningArtifactsHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("writePmPlanningArtifacts");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(writePmPlanningArtifactsOnHost(input));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("writePmPlanningArtifacts", callOptions.hostId, () =>
        client.call("writePmPlanningArtifacts", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    async checkArtifactExistsOnHost(
      input: PmArtifactExistsInput,
      callOptions: PmHostCallOptions,
    ): Promise<boolean> {
      if (callOptions.hostId === "local") {
        return computeArtifactExistsLocally(input, callOptions);
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      const result = await withCallLogging("computeGitBlobShas", callOptions.hostId, () =>
        client.call("computeGitBlobShas", {
          workspaceRoot: input.workspaceRoot,
          paths: [input.relPath],
        }, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
      return typeof result.shas[input.relPath] === "string";
    },
  };
}
