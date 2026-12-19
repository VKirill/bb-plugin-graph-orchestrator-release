import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { m5HostContract } from "@/src/contracts/host";
import type {
  ProbeWorkerProcessHostCallInput,
  ProbeWorkerProcessHostOutput,
  RunZeroLeakWorkerHostCallInput,
  RunZeroLeakWorkerHostOutput,
} from "@/src/contracts/execution-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  probeWorkerProcessOnHost,
  runZeroLeakWorkerOnHost,
} from "./execution-host-repo";

export interface ExecutionHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ExecutionHostCaller {
  runZeroLeakWorker(
    input: RunZeroLeakWorkerHostCallInput,
    options: ExecutionHostCallOptions,
  ): Promise<RunZeroLeakWorkerHostOutput>;
  probeWorkerProcess(
    input: ProbeWorkerProcessHostCallInput,
    options: ExecutionHostCallOptions,
  ): Promise<ProbeWorkerProcessHostOutput>;
}

export interface ExecutionHostClientRepoOptions {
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

export function createExecutionHostClientRepo(
  bb: BbPluginApi,
  options?: ExecutionHostClientRepoOptions,
): ExecutionHostCaller {
  const logger = options?.logger ?? createLogger("ExecutionHostClientRepo");
  const client: ExperimentalHostClient<typeof m5HostContract> = bb.hosts.experimental_client({
    contract: m5HostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: ExecutionHostCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local execution host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local execution host fallback rejected because it is disabled", {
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
      logger.debug("call", "Execution host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Execution host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    runZeroLeakWorker(
      input: RunZeroLeakWorkerHostCallInput,
      callOptions: ExecutionHostCallOptions,
    ): Promise<RunZeroLeakWorkerHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("runZeroLeakWorker");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return runZeroLeakWorkerOnHost(input, { logger, signal: callOptions.signal });
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("runZeroLeakWorker", callOptions.hostId, () =>
        client.call("runZeroLeakWorker", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    probeWorkerProcess(
      input: ProbeWorkerProcessHostCallInput,
      callOptions: ExecutionHostCallOptions,
    ): Promise<ProbeWorkerProcessHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("probeWorkerProcess");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return Promise.resolve(probeWorkerProcessOnHost(input, { logger }));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("probeWorkerProcess", callOptions.hostId, () =>
        client.call("probeWorkerProcess", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createExecutionHostCaller = createExecutionHostClientRepo;
