import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { m7HostContract } from "@/src/contracts/host";
import type {
  ComputeIdentityManifestShaHostCallInput,
  ComputeIdentityManifestShaHostOutput,
  ReadEvolveBlockSkillHostCallInput,
  ReadEvolveBlockSkillHostOutput,
  WriteEvolveBlockSkillHostCallInput,
  WriteEvolveBlockSkillHostOutput,
} from "@/src/contracts/distiller-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  computeIdentityManifestShaOnHost,
  readEvolveBlockSkillOnHost,
  writeEvolveBlockSkillOnHost,
} from "./distiller-host-repo";

export interface DistillerHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface DistillerHostCaller {
  readEvolveBlockSkill(
    input: ReadEvolveBlockSkillHostCallInput,
    options: DistillerHostCallOptions,
  ): Promise<ReadEvolveBlockSkillHostOutput>;
  writeEvolveBlockSkill(
    input: WriteEvolveBlockSkillHostCallInput,
    options: DistillerHostCallOptions,
  ): Promise<WriteEvolveBlockSkillHostOutput>;
  computeIdentityManifestSha(
    input: ComputeIdentityManifestShaHostCallInput,
    options: DistillerHostCallOptions,
  ): Promise<ComputeIdentityManifestShaHostOutput>;
}

export interface DistillerHostClientRepoOptions {
  logger?: StructuredLogger;
  defaultTimeoutMs?: number;
  allowLocalHostFallback?: boolean;
}

function parseAllowLocalHostEnv(rawValue: string | undefined): boolean | undefined {
  const value = rawValue?.trim().toLowerCase();
  if (value === "1" || value === "true") {
    return true;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  return undefined;
}

function resolveAllowLocalHostFallback(explicit?: boolean): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const primary = parseAllowLocalHostEnv(process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST"]);
  if (primary !== undefined) {
    return primary;
  }
  const fallback = parseAllowLocalHostEnv(process.env["GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST_FALLBACK"]);
  if (fallback !== undefined) {
    return fallback;
  }
  if (process.env["NODE_ENV"] === "production") {
    return false;
  }
  return process.env["NODE_ENV"] === "test" || Boolean(process.env["VITEST"]);
}

export function createDistillerHostClientRepo(
  bb: BbPluginApi,
  options?: DistillerHostClientRepoOptions,
): DistillerHostCaller {
  const logger = options?.logger ?? createLogger("DistillerHostClientRepo");
  const client: ExperimentalHostClient<typeof m7HostContract> = bb.hosts.experimental_client({
    contract: m7HostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: DistillerHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local distiller host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local distiller host fallback rejected because it is disabled", {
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
      logger.debug("call", "Distiller host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Distiller host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    readEvolveBlockSkill(
      input: ReadEvolveBlockSkillHostCallInput,
      callOptions: DistillerHostCallOptions,
    ): Promise<ReadEvolveBlockSkillHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("readEvolveBlockSkill");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(readEvolveBlockSkillOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("readEvolveBlockSkill", callOptions.hostId, () =>
        client.call("readEvolveBlockSkill", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    writeEvolveBlockSkill(
      input: WriteEvolveBlockSkillHostCallInput,
      callOptions: DistillerHostCallOptions,
    ): Promise<WriteEvolveBlockSkillHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("writeEvolveBlockSkill");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(writeEvolveBlockSkillOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("writeEvolveBlockSkill", callOptions.hostId, () =>
        client.call("writeEvolveBlockSkill", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    computeIdentityManifestSha(
      input: ComputeIdentityManifestShaHostCallInput,
      callOptions: DistillerHostCallOptions,
    ): Promise<ComputeIdentityManifestShaHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("computeIdentityManifestSha");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(computeIdentityManifestShaOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("computeIdentityManifestSha", callOptions.hostId, () =>
        client.call("computeIdentityManifestSha", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createDistillerHostCaller = createDistillerHostClientRepo;
