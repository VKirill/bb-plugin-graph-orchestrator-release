/** Names of stages, rounds and agents of a run, and what kind of run it is. */
import type {
  HandoffPipelineRecord,
  HandoffRouteKind,
  HandoffStage,
  HandoffStageThreadRecord,
  HandoffWaveTask,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import { isSameStageWork } from "@/src/contracts/stage-keys";
import { classifyRepoPath } from "../route-plan";
import {
  resolveCriticModelRolesForPipeline,
  resolveWorkerModelRoleForWorkType,
  WORK_TYPE_PROFILES,
} from "../work-types";
import type { HandoffSpawnThreadPlan } from "./types";

export function effectivePipelineWorkType(pipeline: HandoffPipelineRecord): HandoffWorkType {
  return pipeline.workType ?? "backend";
}

export const RESEARCH_FANOUT_RAYS = [
  "research-arch",
  "research-patterns",
  "research-deps",
] as const;

export type ResearchFanoutRay = (typeof RESEARCH_FANOUT_RAYS)[number];

/** Finds the places and the cause; the other two passes answer questions a code task rarely has. */
export const DEFAULT_RESEARCH_RAY: ResearchFanoutRay = "research-arch";

/** One pass by default for code tasks; runs without a route plan keep all three. */
export function researchRaysForPipeline(pipeline: HandoffPipelineRecord): ResearchFanoutRay[] {
  const planned = pipeline.routePlan?.researchRays ?? [];
  const rays = RESEARCH_FANOUT_RAYS.filter((ray) => planned.includes(ray));
  return rays.length > 0 ? rays : [...RESEARCH_FANOUT_RAYS];
}

export function initialHandoffStageForRoute(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType = "backend",
  parallelResearchEnabled = false,
): HandoffStage {
  if (workType === "content-post") {
    return "content_draft";
  }
  if (parallelResearchEnabled && (routeKind === "research" || routeKind === "feature")) {
    return "research_fanout";
  }
  return routeKind === "feature" ? "spec_architect" : "wave_exec";
}

export function handoffReviewCriticKindsForRoute(
  routeKind: HandoffRouteKind,
  workType: HandoffWorkType = "backend",
): string[] {
  return resolveCriticModelRolesForPipeline(routeKind, workType);
}

function hashText(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function stableHandoffThreadKey(pipelineId: string, stageKey: string): string {
  const material = pipelineId + ":" + stageKey;
  return "handoff-" + hashText(material, 2166136261) + hashText(material, 3762331603);
}

export function singletonStageKey(stage: HandoffStage, round = 0, closingRound = 0): string {
  if (
    stage === "stage0_verify" ||
    stage === "review_fanout" ||
    stage === "fixer" ||
    stage === "recovery_architect" ||
    stage === "merge_judge"
  ) {
    return stage + ":" + (closingRound > 0 ? "c" + String(closingRound) : "r" + String(round));
  }
  if ((stage === "spec_architect" || stage === "plan_critic") && round > 0) {
    return stage + ":r" + String(round);
  }
  return stage;
}

export function parsePlanStageRound(stageKey: string, stage: "spec_architect" | "plan_critic"): number | null {
  if (stageKey === stage) {
    return 0;
  }
  const match = stageKey.match(new RegExp("^" + stage + ":r(\\d+)$"));
  if (match?.[1] === undefined) {
    return null;
  }
  return Number.parseInt(match[1], 10);
}

export function latestPlanRevisionRound(stageThreads: readonly HandoffStageThreadRecord[]): number {
  let maxRound = 0;
  for (const record of stageThreads) {
    if (record.stage !== "spec_architect" && record.stage !== "plan_critic") {
      continue;
    }
    const parsed = parsePlanStageRound(record.stageKey, record.stage);
    if (parsed !== null && parsed > maxRound) {
      maxRound = parsed;
    }
  }
  return maxRound;
}

export function waveStageKey(task: HandoffWaveTask): string {
  return "wave_exec:w" + String(task.waveIndex) + ":" + task.nodeId;
}

export function reviewStageKey(criticKind: string, round: number, closingRound = 0): string {
  return "review_fanout:" + (closingRound > 0 ? "c" + String(closingRound) : "r" + String(round)) + ":" + criticKind;
}

export function researchStageKey(ray: string): string {
  return "research_fanout:" + ray;
}

export function findStageThread(
  stageThreads: readonly HandoffStageThreadRecord[],
  stageKey: string,
): HandoffStageThreadRecord | null {
  let matched: HandoffStageThreadRecord | null = null;
  for (const record of stageThreads) {
    if (isSameStageWork(record.stageKey, stageKey)) {
      matched = record;
    }
  }
  return matched;
}

export function waveWorkerRole(routeKind: HandoffRouteKind): HandoffSpawnThreadPlan["role"] {
  if (routeKind === "docs") {
    return "docs-writer";
  }
  if (routeKind === "research") {
    return "research-readonly";
  }
  return "code-worker";
}

export function waveWorkerModelRole(routeKind: HandoffRouteKind, workType: HandoffWorkType): string {
  if (routeKind === "research") {
    return "pm-readonly";
  }
  return resolveWorkerModelRoleForWorkType(workType);
}

/**
 * One small, harmless task has nothing a plan review could compare: no split, no order, no overlap.
 * The reviewer of the change still checks it against the goal.
 */
export function isCodeRun(pipeline: HandoffPipelineRecord): boolean {
  return (pipeline.routePlan ?? null) !== null;
}

/** Whether a task of a code run changes code; a plan may hold a text or a document beside it. */
export function isCodeTask(pipeline: HandoffPipelineRecord, task?: Pick<HandoffWaveTask, "workType">): boolean {
  const workType = task?.workType ?? effectivePipelineWorkType(pipeline);
  return isCodeRun(pipeline) && (workType === "backend" || workType === "frontend-design");
}

export function requiresStage0Verification(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.routeKind !== "research" &&
    pipeline.routeKind !== "docs" &&
    (WORK_TYPE_PROFILES[effectivePipelineWorkType(pipeline)].requiresStage0Build || planOwnsCode(pipeline));
}

/** A plan made under the rules for texts may still change source files; those are checked and reviewed like any code. */
function planOwnsCode(pipeline: HandoffPipelineRecord): boolean {
  return pipeline.waveTasks.some(task => task.ownsPaths.some(path => classifyRepoPath(path) === "code"));
}
