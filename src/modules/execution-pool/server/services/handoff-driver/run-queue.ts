/** One thing at a time per run. */
import type { HandoffPlannerEvent } from "@/src/modules/execution-pool";
import type { HandoffDriverSettings } from "./contract";
import type { DriverParts } from "./parts";
import { normalizeError } from "./shared";

/** What the other parts and the service use of this one. */
export interface RunQueuePart {
  enqueuePipelineOp: <T>(pipelineId: string, operation: () => Promise<T>) => Promise<T>;
  publishPipelineUpdated: (pipelineId: string) => void;
  resolveSettings: (projectId: string) => Promise<HandoffDriverSettings>;
  planAndExecute: (pipelineId: string, event: HandoffPlannerEvent) => Promise<void>;
}

export function createRunQueue(run: DriverParts): RunQueuePart {
  const { operationChains, handoffRepo, coreBridgeService, deps, logger } = run;

  function enqueuePipelineOp<T>(pipelineId: string, operation: () => Promise<T>): Promise<T> {
    const previous = operationChains.get(pipelineId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(operation);
    const settled = run.then(() => undefined, () => undefined).then(() => {
      // Whoever came after this one has put its own entry here.
      if (operationChains.get(pipelineId) === settled) operationChains.delete(pipelineId);
    });
    operationChains.set(pipelineId, settled);
    return run;
  }

  function publishPipelineUpdated(pipelineId: string): void {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    if (pipeline === null) {
      return;
    }
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "handoff.pipeline.updated",
      runId: pipeline.runId,
      pipelineId: pipeline.pipelineId,
      stage: pipeline.stage,
      status: pipeline.status,
      pipeline,
      stageThreads: handoffRepo.listStageThreads(pipelineId),
    });
  }

  async function resolveSettings(projectId: string): Promise<HandoffDriverSettings> {
    if (deps.getSettings === undefined) {
      return {};
    }
    try {
      return await deps.getSettings(projectId);
    } catch (error) {
      logger.warn("settings", "Handoff settings lookup failed; deterministic defaults used", {
        error: normalizeError(error),
      });
      return {};
    }
  }

  async function planAndExecute(
    pipelineId: string,
    event: HandoffPlannerEvent,
  ): Promise<void> {
    const work = await run.planOwedWork(pipelineId, event);
    if (work !== null) await run.executeActions(work.pipeline, work.actions);
  }

  return {
    enqueuePipelineOp,
    publishPipelineUpdated,
    resolveSettings,
    planAndExecute,
  };
}
