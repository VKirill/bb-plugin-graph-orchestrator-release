import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  CanonicalizePathsInput,
  CanonicalizePathsOutput,
  VerifyArtifactReceiptHostInput,
  VerifyArtifactReceiptHostOutput,
} from "@/src/contracts/dag-schemas";
import { hostContract, type HostProbeOutput } from "@/src/contracts/host";
import {
  canonicalizeWorkspacePaths,
  verifyDiskArtifactReceipt,
} from "./host-filesystem-repo";
import { probeHostEnvironment } from "./host-probe-repo";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export interface HostCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface HostClientRepoOptions {
  logger?: StructuredLogger;
  defaultTimeoutMs?: number;
  localDataDir?: string;
  allowLocalHostFallback?: boolean;
}

export interface HostClientRepo {
  probe(hostId: string, opts?: HostCallOptions): Promise<HostProbeOutput>;
  canonicalizePaths(
    hostId: string,
    input: CanonicalizePathsInput,
    opts?: HostCallOptions,
  ): Promise<CanonicalizePathsOutput>;
  verifyArtifactReceipt(
    hostId: string,
    input: VerifyArtifactReceiptHostInput,
    opts?: HostCallOptions,
  ): Promise<VerifyArtifactReceiptHostOutput>;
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

export function createHostClientRepo(bb: BbPluginApi, options?: HostClientRepoOptions): HostClientRepo {
  const logger = options?.logger ?? createLogger("HostClientRepo");
  const client: ExperimentalHostClient<typeof hostContract> = bb.hosts.experimental_client({
    contract: hostContract,
  });
  const localDataDir = options?.localDataDir ?? path.join(tmpdir(), "bb-plugin-graph-orchestrator");
  const allowLocalHostFallback = resolveAllowLocalHostFallback(options?.allowLocalHostFallback);

  function resolveTimeoutMs(opts?: HostCallOptions): number | undefined {
    return opts?.timeoutMs ?? options?.defaultTimeoutMs;
  }

  function ensureLocalHostAllowed(method: string): Error | null {
    if (allowLocalHostFallback) {
      logger.debug("call", "Local host fallback allowed", { method, hostId: "local" });
      return null;
    }
    logger.warn("call", "Local host fallback rejected because it is disabled", {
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
      logger.debug("call", "Host call succeeded", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
      });
      return result;
    } catch (error) {
      logger.error("call", "Host call failed", {
        method,
        hostId,
        durationMs: Date.now() - startedAt,
        code: error instanceof Error ? error.name : "unknown",
      });
      throw error;
    }
  }

  return {
    probe(hostId: string, opts?: HostCallOptions): Promise<HostProbeOutput> {
      if (hostId === "local") {
        const denied = ensureLocalHostAllowed("probe");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        opts?.signal?.throwIfAborted();
        return Promise.resolve(probeHostEnvironment(localDataDir));
      }
      const timeoutMs = resolveTimeoutMs(opts);
      return withCallLogging("probe", hostId, () =>
        client.call("probe", null, { hostId, signal: opts?.signal, timeoutMs }),
      );
    },
    canonicalizePaths(
      hostId: string,
      input: CanonicalizePathsInput,
      opts?: HostCallOptions,
    ): Promise<CanonicalizePathsOutput> {
      if (hostId === "local") {
        const denied = ensureLocalHostAllowed("canonicalizePaths");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        opts?.signal?.throwIfAborted();
        return Promise.resolve(canonicalizeWorkspacePaths(input));
      }
      const timeoutMs = resolveTimeoutMs(opts);
      return withCallLogging("canonicalizePaths", hostId, () =>
        client.call("canonicalizePaths", input, { hostId, signal: opts?.signal, timeoutMs }),
      );
    },
    verifyArtifactReceipt(
      hostId: string,
      input: VerifyArtifactReceiptHostInput,
      opts?: HostCallOptions,
    ): Promise<VerifyArtifactReceiptHostOutput> {
      if (hostId === "local") {
        const denied = ensureLocalHostAllowed("verifyArtifactReceipt");
        if (denied !== null) {
          return Promise.reject(denied);
        }
        opts?.signal?.throwIfAborted();
        return Promise.resolve(verifyDiskArtifactReceipt(input));
      }
      const timeoutMs = resolveTimeoutMs(opts);
      return withCallLogging("verifyArtifactReceipt", hostId, () =>
        client.call("verifyArtifactReceipt", input, { hostId, signal: opts?.signal, timeoutMs }),
      );
    },
  };
}
