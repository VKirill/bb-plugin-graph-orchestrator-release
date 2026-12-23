/** Answers questions about runs. */
import {
  type HandoffGetStatusCallInput,
  handoffGetStatusInputSchema,
  type HandoffGetStatusOutput,
  type HandoffListPipelinesCallInput,
  handoffListPipelinesInputSchema,
  type HandoffListPipelinesOutput,
  type HandoffSidebarThreadStatusesCallInput,
  handoffSidebarThreadStatusesInputSchema,
  type HandoffSidebarThreadStatusesOutput,
} from "@/src/contracts/handoff-schemas";
import { buildHandoffPreviewDirective } from "@/src/modules/execution-pool";
import {
  byFinishDesc,
  collectRunNotes,
  describeNotesOnFiles,
  notesOnFiles,
  type RunNote,
} from "../../../models/run-notes";
import type { DriverParts } from "./parts";
import { normalizeError } from "./shared";

/** What the other parts and the service use of this one. */
export interface RunQueriesPart {
  getStatus: (input: HandoffGetStatusCallInput) => HandoffGetStatusOutput;
  getSidebarThreadStatuses: (
    input: HandoffSidebarThreadStatusesCallInput,
  ) => HandoffSidebarThreadStatusesOutput;
  listPipelines: (input?: HandoffListPipelinesCallInput) => HandoffListPipelinesOutput;
  listRunNotes: (input: { projectId?: string; limit: number }) => RunNote[];
  earlierNotesOn: (projectId: string, ownsPaths: readonly string[]) => string[];
}

export function createRunQueries(run: DriverParts): RunQueriesPart {
  const { handoffRepo, logger } = run;

  function getStatus(input: HandoffGetStatusCallInput): HandoffGetStatusOutput {
    const parsed = handoffGetStatusInputSchema.parse(input);
    const pipeline = handoffRepo.getPipelineByRunId(parsed.runId);
    return {
      pipeline,
      stageThreads: pipeline === null ? [] : handoffRepo.listStageThreads(pipeline.pipelineId),
      ...(pipeline === null ? {} : { previewDirective: buildHandoffPreviewDirective(pipeline.runId) }),
    };
  }

  function getSidebarThreadStatuses(
    input: HandoffSidebarThreadStatusesCallInput,
  ): HandoffSidebarThreadStatusesOutput {
    const parsed = handoffSidebarThreadStatusesInputSchema.parse(input);
    return handoffRepo.getSidebarBadgesByThreadIds(parsed.keys);
  }

  function listPipelines(input?: HandoffListPipelinesCallInput): HandoffListPipelinesOutput {
    const parsed = handoffListPipelinesInputSchema.parse(input ?? {});
    return handoffRepo.listPipelines({
      ...(parsed.projectId === undefined ? {} : { projectId: parsed.projectId }),
      ...(parsed.status === undefined ? {} : { status: parsed.status }),
      limit: parsed.limit,
    });
  }

  function listRunNotes({ projectId, limit }: { projectId?: string; limit: number }): RunNote[] {
    const finished = handoffRepo.listLastFinishedRuns({ ...(projectId === undefined ? {} : { projectId }), limit });
    return collectRunNotes(finished.map((pipeline) => ({
      pipeline,
      forms: [...run.formsOf(handoffRepo.listStageThreads(pipeline.pipelineId).filter(({ stage }) => stage === "review_fanout")).values()],
    })));
  }

  /** What the last 20 finished runs noted on these files. A start never fails for it. */
  function earlierNotesOn(projectId: string, ownsPaths: readonly string[]): string[] {
    try {
      const text = describeNotesOnFiles(notesOnFiles(listRunNotes({ projectId, limit: 20 }), ownsPaths));
      return text === null ? [] : [text];
    } catch (error) {
      logger.warn("startPipeline", "Notes of earlier reviews were not read", { projectId, error: normalizeError(error) });
      return [];
    }
  }

  return {
    getStatus,
    getSidebarThreadStatuses,
    listPipelines,
    listRunNotes,
    earlierNotesOn,
  };
}
