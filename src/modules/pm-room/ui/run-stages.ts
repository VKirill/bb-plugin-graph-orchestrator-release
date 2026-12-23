/** Which stages of a run are shown, and what each of them really did. */
import type { HandoffPipelineRecord, HandoffStage, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { baseStageKeyOf } from "@/src/contracts/stage-keys";
import { plural, STAGE_WORDS } from "./run-words";

export type StepState = "done" | "active" | "pending" | "blocked";

export interface RunStage {
  stage: HandoffStage;
  label: string;
  state: StepState;
  records: readonly HandoffStageThreadRecord[];
}

type StageRecords = readonly HandoffStageThreadRecord[];

/** Where the run is. A failed run stands at the stage it failed at. */
export function placeOfRun(pipeline: Pick<HandoffPipelineRecord, "stage" | "failedStage">): HandoffStage {
  return pipeline.stage === "failed" ? pipeline.failedStage ?? "failed" : pipeline.stage;
}

function researchLabel(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): string {
  const started = new Set(stageThreads.filter(({ stage }) => stage === "research_fanout").map(({ stageKey }) => baseStageKeyOf(stageKey)));
  const rays = Math.max(started.size, pipeline.routePlan?.researchRays.length ?? 0);
  return STAGE_WORDS.research_fanout + (rays > 1 ? ": " + plural(rays, "направление", "направления", "направлений") : "");
}

/** Every stage this kind of run may pass, in order. */
function stagesOfRoute(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): readonly { stage: HandoffStage; label: string }[] {
  const place = placeOfRun(pipeline);
  const ran = (stage: HandoffStage): boolean => place === stage || stageThreads.some((record) => record.stage === stage);
  const named = (stage: HandoffStage, label = STAGE_WORDS[stage]) => ({ stage, label });
  const only = (stage: HandoffStage) => (ran(stage) ? [named(stage)] : []);
  const workType = pipeline.workType ?? "backend";
  if (workType === "content-post") {
    return [
      named("content_draft"),
      named("content_voice_review"),
      ...(pipeline.fixRound > 0 ? [named("content_revise")] : only("content_revise")),
      named("content_ai_detect"),
      named("done", "Готовый пост"),
    ];
  }
  const research = pipeline.parallelResearchEnabled === true || ran("research_fanout")
    ? [named("research_fanout", researchLabel(pipeline, stageThreads))] : [];
  if (pipeline.routeKind === "research") {
    return [...research, named("wave_exec", research.length > 0 ? "Сводка отчётов" : "Исследование"), named("done", "Итог")];
  }
  const hasChecks = ran("stage0_verify") ||
    (pipeline.routeKind !== "docs" && workType !== "research-docs" && workType !== "marketing-ads");
  return [
    ...(pipeline.routeKind === "feature" ? [...research, named("spec_architect"), named("plan_critic")] : []),
    named("wave_exec"),
    ...(hasChecks ? [named("stage0_verify")] : []),
    named("review_fanout"),
    ...(pipeline.fixRound > 0 ? [named("fixer")] : only("fixer")),
    ...only("recovery_architect"),
    // A run that is clean ends without a judge, so nobody is promised one.
    ...only("merge_judge"),
  ];
}

function stateOf(pipeline: HandoffPipelineRecord, records: StageRecords, position: number): StepState {
  if (pipeline.status === "completed") return "done";
  // Nobody works in a closed run any more, whatever its agents were at.
  if (pipeline.status === "closed") return records.length === 0 ? "pending" : "done";
  if (position === 0) return pipeline.status === "running" ? "active" : "blocked";
  if (records.some(({ status }) => status === "running")) return "active";
  if (position < 0) return "done";
  const latest = records.at(-1);
  if (latest === undefined) return "pending";
  return pipeline.status === "failed" && (latest.status !== "completed" || latest.verdict !== "pass") ? "blocked" : "done";
}

/** A stage the run went past without anybody working in it was skipped. It is left out instead of being called done. */
export function stagesOfRun(pipeline: HandoffPipelineRecord, stageThreads: StageRecords): RunStage[] {
  const ordered = stagesOfRoute(pipeline, stageThreads);
  const place = ordered.findIndex(({ stage }) => stage === placeOfRun(pipeline));
  const isOver = pipeline.status === "completed";
  return ordered.flatMap(({ stage, label }, index) => {
    const records = stageThreads.filter((record) => record.stage === stage);
    const isPassed = isOver || (place >= 0 && index < place);
    if (isPassed && records.length === 0 && stage !== "done") return [];
    // Without a known place only the records tell something: every stage then counts as one that may still come.
    return [{ stage, label, state: stateOf(pipeline, records, place < 0 ? 1 : index - place), records }];
  });
}
