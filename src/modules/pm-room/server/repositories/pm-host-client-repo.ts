import type { BbPluginApi, ExperimentalHostClient } from "@get-bb/plugin-sdk";
import { hostContract } from "@/src/contracts/host";
import type { LocateSectionsHostInput, LocateSectionsHostOutput } from "@/src/contracts/section-schemas";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { sectionPlaceOf } from "@/src/shared/repository-around";

/** A machine that needs longer for a few small files is away. */
const SMALL_LOOK_MS = 10_000;

export interface PmHostCallOptions {
  hostId: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PmHostCaller {
  /** Asks a machine which sections folders belong to. */
  locateSections(input: LocateSectionsHostInput, options: PmHostCallOptions): Promise<LocateSectionsHostOutput>;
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

  return {
    async locateSections(input, { hostId, signal, timeoutMs }) {
      if (hostId === "local") {
        if (!allowLocalHostFallback) {
          logger.warn("locateSections", "Local PM host fallback rejected because it is disabled", { hostId });
          throw new Error("Local host fallback is disabled; pass an enrolled BB hostId or set GRAPH_ORCHESTRATOR_ALLOW_LOCAL_HOST=1");
        }
        logger.debug("locateSections", "Local PM host fallback allowed", { hostId });
        return { sections: input.folders.map(sectionPlaceOf) };
      }
      const startedAt = Date.now();
      try {
        const answer = await client.call("locateSections", input,
          { hostId, ...(signal === undefined ? {} : { signal }), timeoutMs: timeoutMs ?? options?.defaultTimeoutMs ?? SMALL_LOOK_MS });
        logger.debug("locateSections", "PM host call succeeded", { hostId, durationMs: Date.now() - startedAt });
        return answer;
      } catch (error) {
        logger.error("locateSections", "PM host call failed", {
          hostId, durationMs: Date.now() - startedAt, code: error instanceof Error ? error.name : "unknown",
        });
        throw error;
      }
    },
  };
}
