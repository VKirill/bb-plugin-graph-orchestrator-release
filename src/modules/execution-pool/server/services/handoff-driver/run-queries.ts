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
import type { SectionOrProject } from "@/src/contracts/section-schemas";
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
  listRunNotes: (input: { projectId?: string; notRuns?: readonly string[]; limit: number }) => RunNote[];
  earlierNotesOn: (section: SectionOrProject, ownsPaths: readonly string[]) => string[];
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
      ...(parsed.waitsForRelease === undefined ? {} : { waitsForRelease: parsed.waitsForRelease }),
      limit: parsed.limit,
    });
  }

  function listRunNotes(of: { projectId?: string; notRuns?: readonly string[]; limit: number }): RunNote[] {
    const finished = handoffRepo.listLastFinishedRuns(of);
    return collectRunNotes(finished.map((pipeline) => ({
      pipeline,
      forms: [...run.formsOf(handoffRepo.listStageThreads(pipeline.pipelineId).filter(({ stage }) => stage === "review_fanout")).values()],
    })));
  }

  /** What the last 20 finished runs of the section noted on these files. A start never fails for it. */
  function earlierNotesOn(section: SectionOrProject, ownsPaths: readonly string[]): string[] {
    const { projectId } = section;
    try {
      // In another repository a file of the same name is another file.
      const notRuns = handoffRepo.runsBySection(section).elsewhere;
      const text = describeNotesOnFiles(notesOnFiles(listRunNotes({ projectId, notRuns, limit: 20 }), ownsPaths));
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
