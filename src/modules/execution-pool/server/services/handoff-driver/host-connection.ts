/** On which machine a run works, and whether that machine answers. */
import type {
  HandoffInfrastructureInterruptionKind,
  HandoffPipelineRecord,
} from "@/src/contracts/handoff-schemas";
import type { DriverParts } from "./parts";
import { fallbackHostConnectedForInterruption, normalizeError, UNKNOWN_HOST_RETRY_AFTER_MS } from "./shared";

/** What the other parts and the service use of this one. */
export interface HostConnectionPart {
  resolveHostConnected: (
    pipeline: HandoffPipelineRecord,
    kind?: HandoffInfrastructureInterruptionKind,
    signal?: AbortSignal,
    waitStartedAt?: number,
  ) => Promise<boolean>;
}

export function createHostConnection(run: DriverParts): HostConnectionPart {
  const { coreBridgeService, logger, deps, nowFn } = run;

  /**
   * Prefer the current environment binding, including for runs stored with an inherited host.
   * Only unbound runs may fall back to their parent's host.
   */
  async function resolveRunHostId(
    pipeline: HandoffPipelineRecord,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (pipeline.environmentId !== null && typeof coreBridgeService.resolveEnvironmentWorkspace === "function") {
      try {
        const environment = await coreBridgeService.resolveEnvironmentWorkspace({
          environmentId: pipeline.environmentId,
          ...(signal === undefined ? {} : { signal }),
        });
        if (environment.hostId !== null) {
          return environment.hostId;
        }
      } catch (error) {
        logger.debug("hostStatus", "Environment host lookup failed", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    if (pipeline.environmentId !== null || pipeline.hostId !== null) return pipeline.hostId;
    if (pipeline.parentThreadId !== null && typeof coreBridgeService.resolveThreadWorkspace === "function") {
      try {
        const workspace = await coreBridgeService.resolveThreadWorkspace({ threadId: pipeline.parentThreadId });
        if (workspace.hostId !== null) {
          return workspace.hostId;
        }
      } catch (error) {
        logger.debug("hostStatus", "Parent thread host lookup failed", {
          pipelineId: pipeline.pipelineId,
          error: normalizeError(error),
        });
      }
    }
    return null;
  }

  /** true/false when the run's host status is known; null when it cannot be determined. */
  async function probeRunHostConnected(
    pipeline: HandoffPipelineRecord,
    signal?: AbortSignal,
  ): Promise<boolean | null> {
    const hostId = await resolveRunHostId(pipeline, signal);
    try {
      const probed = await deps.isHostConnected?.({
        hostId,
        ...(signal === undefined ? {} : { signal }),
      });
      if (probed !== null && probed !== undefined) return probed;
      if (hostId !== null && deps.probeHost !== undefined) {
        // Any successful RPC response proves the daemon is serving this host (stock BB 0.52).
        await deps.probeHost(hostId, signal);
        logger.debug("hostStatus", "[FIX:C10] Execution host responded to the stock RPC probe", {
          pipelineId: pipeline.pipelineId, hostId,
        });
        return true;
      }
      return null;
    } catch (error) {
      logger.debug("hostStatus", "[FIX:C10] Host connectivity probe failed", {
        pipelineId: pipeline.pipelineId,
        hostId,
        error: normalizeError(error),
      });
      return false;
    }
  }

  async function resolveHostConnected(
    pipeline: HandoffPipelineRecord,
    kind?: HandoffInfrastructureInterruptionKind,
    signal?: AbortSignal,
    waitStartedAt?: number,
  ): Promise<boolean> {
    const probed = await probeRunHostConnected(pipeline, signal);
    if (probed !== null) {
      return probed;
    }
    // Unknown host status (no host id and no host API): a restart attempt is the only probe
    // left. After a short pause the wait check tries it; repeated interruptions stay bounded.
    if (waitStartedAt !== undefined && nowFn() - waitStartedAt >= UNKNOWN_HOST_RETRY_AFTER_MS) {
      return true;
    }
    return fallbackHostConnectedForInterruption(kind);
  }

  return {
    resolveHostConnected,
  };
}
