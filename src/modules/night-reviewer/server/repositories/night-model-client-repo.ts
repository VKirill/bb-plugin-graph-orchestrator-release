import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import {
  nightReviewerHostContract,
  type ProbeNightReviewModelHostCallInput,
  type ProbeNightReviewModelHostOutput,
  type RunNightReviewModelHostCallInput,
  type RunNightReviewModelHostOutput,
} from "@/src/contracts/host";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import {
  probeNightReviewModelOnHost,
  runNightReviewModelOnHost,
  type NightModelHostRepoOptions,
} from "./night-model-host-repo";

export interface NightModelCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface NightModelCaller {
  runNightReviewModel(
    input: RunNightReviewModelHostCallInput,
    options: NightModelCallOptions,
  ): Promise<RunNightReviewModelHostOutput>;
  probeNightReviewModel(
    input: ProbeNightReviewModelHostCallInput,
    options: NightModelCallOptions,
  ): Promise<ProbeNightReviewModelHostOutput>;
}

export interface NightModelClientRepoOptions {
  logger?: StructuredLogger;
  defaultTimeoutMs?: number;
  allowLocalHostFallback?: boolean;
  localHostOptions?: NightModelHostRepoOptions;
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

export function createNightModelClientRepo(
  bb: BbPluginApi,
  options?: NightModelClientRepoOptions,
): NightModelCaller {
  const logger = options?.logger ?? createLogger("NightModelClientRepo");
  const client: ExperimentalHostClient<typeof nightReviewerHostContract> = bb.hosts.experimental_client({
    contract: nightReviewerHostContract,
  });
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(callOptions: NightModelCallOptions): number | undefined {
    return callOptions.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local night-review model host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local night-review model host fallback rejected because it is disabled", {
      method,
      hostId: "local",
    });
    return new Error(
      "Local host fallback is disabled; pass an enrolled BB hostId or set GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST=1",
    );
  }

  function localOptions(signal?: AbortSignal): NightModelHostRepoOptions {
    return {
      ...(options?.localHostOptions ?? {}),
      logger,
      signal: signal ?? options?.localHostOptions?.signal,
    };
  }

  async function withCallLogging<T>(method: string, hostId: string, fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await fn();
      logger.debug("call", "Night-review model host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Night-review model host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    runNightReviewModel(
      input: RunNightReviewModelHostCallInput,
      callOptions: NightModelCallOptions,
    ): Promise<RunNightReviewModelHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("runNightReviewModel");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return runNightReviewModelOnHost(input, localOptions(callOptions.signal));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("runNightReviewModel", callOptions.hostId, () =>
        client.call("runNightReviewModel", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },

    probeNightReviewModel(
      input: ProbeNightReviewModelHostCallInput,
      callOptions: NightModelCallOptions,
    ): Promise<ProbeNightReviewModelHostOutput> {
      if (callOptions.hostId === "local") {
        const denied = ensureLocalHostAllowed("probeNightReviewModel");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        callOptions.signal?.throwIfAborted();
        return probeNightReviewModelOnHost(input, localOptions(callOptions.signal));
      }
      const timeoutMs = resolveTimeoutMs(callOptions);
      return withCallLogging("probeNightReviewModel", callOptions.hostId, () =>
        client.call("probeNightReviewModel", input, {
          hostId: callOptions.hostId,
          signal: callOptions.signal,
          timeoutMs,
        }),
      );
    },
  };
}

export const createNightModelCaller = createNightModelClientRepo;
