import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type {
  ComputeGitBlobShasHostInput,
  ComputeGitBlobShasHostOutput,
  ReadWikiDirectoryHostInput,
  ReadWikiDirectoryHostOutput,
  WriteWikiPageHostInput,
  WriteWikiPageHostOutput,
} from "@/src/contracts/memory-schemas";
import { hostContract } from "@/src/contracts/host";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  computeGitBlobShasOnHost,
  readWikiDirectoryOnHost,
  writeWikiPageOnHost,
} from "./wiki-host-repo";

export interface MemoryHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface MemoryHostCaller {
  readWikiDirectory(
    input: ReadWikiDirectoryHostInput,
    options: MemoryHostCallOptions,
  ): Promise<ReadWikiDirectoryHostOutput>;
  computeGitBlobShas(
    input: ComputeGitBlobShasHostInput,
    options: MemoryHostCallOptions,
  ): Promise<ComputeGitBlobShasHostOutput>;
  writeWikiPage(
    input: WriteWikiPageHostInput,
    options: MemoryHostCallOptions,
  ): Promise<WriteWikiPageHostOutput>;
}

export interface MemoryHostClientRepoOptions {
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

export function createMemoryHostClientRepo(
  bb: BbPluginApi,
  options?: MemoryHostClientRepoOptions,
): MemoryHostCaller {
  const logger = options?.logger ?? createLogger("MemoryHostClientRepo");
  const client: ExperimentalHostClient<typeof hostContract> = bb.hosts.experimental_client({
    contract: hostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: MemoryHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local memory host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local memory host fallback rejected because it is disabled", {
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
      logger.debug("call", "Memory host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Memory host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    readWikiDirectory(
      input: ReadWikiDirectoryHostInput,
      callOptions: MemoryHostCallOptions,
    ): Promise<ReadWikiDirectoryHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("readWikiDirectory");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(readWikiDirectoryOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("readWikiDirectory", callOptions.hostId, () =>
        client.call("readWikiDirectory", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    computeGitBlobShas(
      input: ComputeGitBlobShasHostInput,
      callOptions: MemoryHostCallOptions,
    ): Promise<ComputeGitBlobShasHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("computeGitBlobShas");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(computeGitBlobShasOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("computeGitBlobShas", callOptions.hostId, () =>
        client.call("computeGitBlobShas", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    writeWikiPage(
      input: WriteWikiPageHostInput,
      callOptions: MemoryHostCallOptions,
    ): Promise<WriteWikiPageHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("writeWikiPage");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(writeWikiPageOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("writeWikiPage", callOptions.hostId, () =>
        client.call("writeWikiPage", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createMemoryHostCaller = createMemoryHostClientRepo;
