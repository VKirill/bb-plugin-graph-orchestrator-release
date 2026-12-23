/** Gives every agent about to start what earlier stages found. */
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { acceptedOnFiles } from "../autonomy-and-feedback";
import { buildStagePrompt } from "../handoff-state-machine";
import { cardRepairContext } from "./card-repairs";
import { activeClosingRound } from "./closing-rounds";
import {
  closingItemsAndChecks,
  earlierFindingsOf,
  judgeOpenItems,
  notedFindingsFor,
  owedBlockers,
  previousFindingsOf,
} from "./findings";
import { repairAttemptOf } from "./repair-counts";
import type {
  HandoffPlannerAction,
  HandoffPromptContext,
  HandoffSpawnThreadPlan,
  HandoffTransitionRuntimeContext,
} from "./types";

function stripInternalPromptMetadata(
  thread: HandoffSpawnThreadPlan,
): HandoffSpawnThreadPlan {
  const {
    promptContext: _promptContext,
    promptPipeline: _promptPipeline,
    ...publicThread
  } = thread;
  void _promptContext;
  void _promptPipeline;
  return publicThread;
}

export function enrichSpawnActionsWithUpstreamContext(
  actions: readonly HandoffPlannerAction[],
  fallbackPipeline: HandoffPipelineRecord,
  upstreamStageThreads: readonly HandoffStageThreadRecord[],
  runtimeContext: HandoffTransitionRuntimeContext,
): HandoffPlannerAction[] {
  return actions.map(action => {
    if (action.type !== "spawn_threads") {
      return action;
    }
    return {
      ...action,
      threads: action.threads.map(thread => {
        const promptPipeline = thread.promptPipeline ?? fallbackPipeline;
        const given = thread.promptContext?.blockers ?? [];
        const accepted = runtimeContext.acceptedFindingIds;
        const ofCards = action.stage === "fixer"
          ? cardRepairContext(promptPipeline, upstreamStageThreads, thread.stageKey, accepted, runtimeContext.reviews)
          : null;
        const owed = action.stage === "merge_judge"
          ? judgeOpenItems(promptPipeline, upstreamStageThreads, accepted, given)
          : action.stage === "review_fanout" && activeClosingRound(promptPipeline) > 0
          ? closingItemsAndChecks(promptPipeline, upstreamStageThreads, given)
          : given.length > 0 || thread.nodeId !== null
            ? given
            : ofCards !== null
            ? ofCards.blockers
            : owedBlockers(action.stage, promptPipeline, upstreamStageThreads, accepted, thread.promptContext?.planRevisionRound);
        const earlier = action.stage === "fixer" || action.stage === "recovery_architect"
          ? earlierFindingsOf(promptPipeline, upstreamStageThreads, ofCards?.allOpen ?? owed, accepted, runtimeContext.reviews)
          : null;
        const promptContext: HandoffPromptContext = {
          ...(thread.promptContext ?? {}),
          ...(owed.length > 0 ? { blockers: owed } : {}),
          role: thread.role,
          upstreamStageThreads,
          // Added here, because a reviewer starts in many ways: planned, asked again, or after a lost connection.
          ...(action.stage === "review_fanout" && thread.promptContext?.criticKind !== undefined
            ? {
                previousFindings: previousFindingsOf(
                  thread.promptContext.criticKind, promptPipeline, upstreamStageThreads, runtimeContext.acceptedFindingIds,
                ),
              }
            : {}),
          ...(action.stage !== "review_fanout" && action.stage !== "merge_judge" ? {} : {
            acceptedFindings: acceptedOnFiles(runtimeContext.acceptedFindings ?? [], [
              ...(promptPipeline.reviewChange?.files ?? []).map(({ path }) => path), ...(promptPipeline.reviewChange?.otherPaths ?? []),
              ...promptPipeline.waveTasks.flatMap(({ ownsPaths }) => ownsPaths),
            ]),
          }),
          notedFindings: notedFindingsFor(action.stage, thread.modelRole, promptPipeline, upstreamStageThreads, runtimeContext.reviews),
          ...(action.stage !== "fixer" ? {} : {
            repairAttempt: repairAttemptOf(promptPipeline, upstreamStageThreads, thread.stageKey, thread.nodeId),
          }),
          ...(thread.nodeId === null ? {} : { repairedNodeId: thread.nodeId }),
          ...(ofCards === null ? {} : { cardRepair: ofCards.cardRepair }),
          ...(earlier === null ? {} : { closedFindings: earlier.closed, unconfirmedFindings: earlier.unconfirmed }),
          ...(runtimeContext.projectContextSummary === undefined
            ? {}
            : { projectContextSummary: runtimeContext.projectContextSummary }),
          ...(runtimeContext.ownerRules === undefined ? {} : { ownerRules: runtimeContext.ownerRules }),
          ...(runtimeContext.projectStructure === undefined ? {} : { projectStructure: runtimeContext.projectStructure }),
        };
        return {
          ...stripInternalPromptMetadata(thread),
          prompt: buildStagePrompt(action.stage, promptPipeline, promptContext),
        };
      }),
    };
  });
}
