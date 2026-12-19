import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { m4HostContract } from "@/src/contracts/host";
import type {
  TddFailFirstHostInput,
  TddFailFirstHostOutput,
  WriteSpecArtifactsHostInput,
  WriteSpecArtifactsHostOutput,
} from "@/src/contracts/spec-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  runTddFailFirstOnHost,
  writeSpecArtifactsOnHost,
} from "./spec-host-repo";

export interface SpecHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SpecHostCaller {
  writeSpecArtifacts(
    input: WriteSpecArtifactsHostInput,
    options: SpecHostCallOptions,
  ): Promise<WriteSpecArtifactsHostOutput>;
  runTddFailFirst(
    input: TddFailFirstHostInput,
    options: SpecHostCallOptions,
  ): Promise<TddFailFirstHostOutput>;
}

export interface SpecHostClientRepoOptions {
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

export function createSpecHostClientRepo(
  bb: BbPluginApi,
  options?: SpecHostClientRepoOptions,
): SpecHostCaller {
  const logger = options?.logger ?? createLogger("SpecHostClientRepo");
  const client: ExperimentalHostClient<typeof m4HostContract> = bb.hosts.experimental_client({
    contract: m4HostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: SpecHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local spec host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local spec host fallback rejected because it is disabled", {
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
      logger.debug("call", "Spec host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Spec host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    writeSpecArtifacts(
      input: WriteSpecArtifactsHostInput,
      callOptions: SpecHostCallOptions,
    ): Promise<WriteSpecArtifactsHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("writeSpecArtifacts");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(writeSpecArtifactsOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("writeSpecArtifacts", callOptions.hostId, () =>
        client.call("writeSpecArtifacts", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    runTddFailFirst(
      input: TddFailFirstHostInput,
      callOptions: SpecHostCallOptions,
    ): Promise<TddFailFirstHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("runTddFailFirst");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return runTddFailFirstOnHost(input, { logger, signal: callOptions.signal });
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("runTddFailFirst", callOptions.hostId, () =>
        client.call("runTddFailFirst", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createSpecHostCaller = createSpecHostClientRepo;
