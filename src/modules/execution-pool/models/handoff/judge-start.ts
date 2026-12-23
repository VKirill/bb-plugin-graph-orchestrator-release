/** Starts the checks and the judge. */
import type { HandoffPipelineRecord } from "@/src/contracts/handoff-schemas";
import { makeSpawnAction } from "./actions";
import { activeClosingRound } from "./closing-rounds";
import { singletonStageKey } from "./stage-keys";
import type { HandoffPlannerAction } from "./types";

export function spawnMergeJudgeActions(
  pipeline: HandoffPipelineRecord,
  blockers: readonly string[] = [],
): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "merge_judge" },
    makeSpawnAction("merge_judge", pipeline, [{
      stageKey: singletonStageKey("merge_judge", pipeline.fixRound, activeClosingRound(pipeline)),
      role: "critic",
      modelRole: "merge-judge",
      title: pipeline.title + " — merge judge",
      waveIndex: null,
      nodeId: null,
      promptContext: { blockers },
    }]),
  ];
}

export function runStage0Actions(pipeline: HandoffPipelineRecord): HandoffPlannerAction[] {
  return [
    { type: "mark_status", stage: "stage0_verify" },
    {
      type: "run_host_stage0",
      stageKey: singletonStageKey("stage0_verify", pipeline.fixRound, activeClosingRound(pipeline)),
      waveIndex: pipeline.currentWaveIndex,
      round: pipeline.fixRound,
    },
  ];
}
