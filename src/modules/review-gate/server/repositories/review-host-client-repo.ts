import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { m6HostContract } from "@/src/contracts/host";
import type {
  RunStage0ScratchMergeHostCallInput,
  RunStage0ScratchMergeHostOutput,
  VerifyFindingEvidenceHostCallInput,
  VerifyFindingEvidenceHostOutput,
} from "@/src/contracts/review-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  runStage0ScratchMergeOnHost,
  verifyFindingEvidenceOnHost,
} from "./review-host-repo";

export interface ReviewHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ReviewHostCaller {
  runStage0ScratchMerge(
    input: RunStage0ScratchMergeHostCallInput,
    options: ReviewHostCallOptions,
  ): Promise<RunStage0ScratchMergeHostOutput>;
  verifyFindingEvidence(
    input: VerifyFindingEvidenceHostCallInput,
    options: ReviewHostCallOptions,
  ): Promise<VerifyFindingEvidenceHostOutput>;
}

export interface ReviewHostClientRepoOptions {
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

export function createReviewHostClientRepo(
  bb: BbPluginApi,
  options?: ReviewHostClientRepoOptions,
): ReviewHostCaller {
  const logger = options?.logger ?? createLogger("ReviewHostClientRepo");
  const client: ExperimentalHostClient<typeof m6HostContract> = bb.hosts.experimental_client({
    contract: m6HostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: ReviewHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local review host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local review host fallback rejected because it is disabled", {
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
      logger.debug("call", "Review host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Review host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    runStage0ScratchMerge(
      input: RunStage0ScratchMergeHostCallInput,
      callOptions: ReviewHostCallOptions,
    ): Promise<RunStage0ScratchMergeHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("runStage0ScratchMerge");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return runStage0ScratchMergeOnHost(input, { logger, signal: callOptions.signal });
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("runStage0ScratchMerge", callOptions.hostId, () =>
        client.call("runStage0ScratchMerge", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    verifyFindingEvidence(
      input: VerifyFindingEvidenceHostCallInput,
      callOptions: ReviewHostCallOptions,
    ): Promise<VerifyFindingEvidenceHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("verifyFindingEvidence");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(verifyFindingEvidenceOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("verifyFindingEvidence", callOptions.hostId, () =>
        client.call("verifyFindingEvidence", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createReviewHostCaller = createReviewHostClientRepo;
