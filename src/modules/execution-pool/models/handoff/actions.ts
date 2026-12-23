/** Builds the planner's decisions. */
import type {
  HandoffHumanStopReason,
  HandoffOwnerStop,
  HandoffPipelineRecord,
  HandoffStage,
  HandoffStageThreadRecord,
} from "@/src/contracts/handoff-schemas";
import { boundResearchReport, RESEARCH_REPORT_STORED_CHARS } from "../handoff-prompts";
import { buildStagePrompt } from "../handoff-state-machine";
import { idsOfSetAside } from "../set-aside";
import { singletonStageKey, stableHandoffThreadKey } from "./stage-keys";
import {
  AGENTS_BESIDE_CARDS,
  AGENTS_PER_CARD,
  type HandoffPlannerAction,
  type HandoffPlannerEvent,
  type HandoffPromptContext,
  type HandoffSpawnThreadPlan,
  MIN_AGENT_LIMIT,
  type StructuredHandoffVerdict,
} from "./types";
import { extractStructuredHandoffVerdict, textBeforeHandoffStatus } from "./verdict-text";

export function countLlmStageSpawns(
  stageThreads: readonly HandoffStageThreadRecord[],
): number {
  let count = 0;
  for (const record of stageThreads) {
    if (record.role !== "host") {
      count += 1;
    }
  }
  return count;
}

/** The brake for a run that goes in circles. Every card brings its own coder and repairs, so it raises the limit. */
export function mayStartAnotherAgent(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
): boolean {
  return agentsLeft(pipeline, stageThreads) > 0;
}

export function agentsLeft(pipeline: HandoffPipelineRecord, stageThreads: readonly HandoffStageThreadRecord[]): number {
  const cards = pipeline.waveTasks.length + idsOfSetAside(pipeline).length;
  return Math.max(MIN_AGENT_LIMIT, AGENTS_BESIDE_CARDS + AGENTS_PER_CARD * cards) - countLlmStageSpawns(stageThreads);
}

function evidencePreservingReportSummary(reportText: string, verdictSummary: string | null): string | null {
  const evidence = reportText.trim();
  if (evidence === "") {
    return verdictSummary;
  }
  if (verdictSummary === null || verdictSummary.trim() === "") {
    return evidence;
  }
  return evidence.includes(verdictSummary)
    ? evidence
    : evidence + "\nStructured summary: " + verdictSummary;
}

export function ownerStopOfVerdict(verdict: StructuredHandoffVerdict): HandoffOwnerStop | null {
  return verdict.stopReason === null ? null : { reason: verdict.stopReason, need: verdict.stopReason === "none" ? null : verdict.ownerNeed };
}

export function overlayEventOutcome(
  stageThreads: readonly HandoffStageThreadRecord[],
  event: HandoffPlannerEvent,
): HandoffStageThreadRecord[] {
  if (
    event.type !== "thread.idle" &&
    event.type !== "thread.failed" &&
    event.type !== "thread.archived" &&
    event.type !== "thread.infrastructure_interrupted"
  ) {
    return [...stageThreads];
  }
  return stageThreads.map(record => {
    if (record.threadId !== event.threadId || record.status !== "running") {
      return record;
    }
    if (event.type === "thread.idle") {
      const verdict = event.verdict ?? extractStructuredHandoffVerdict(event.lastAssistantText, record.stage);
      const draftText =
        record.stage === "content_draft" ||
        record.stage === "content_revise" ||
        record.stage === "research_fanout"
          ? textBeforeHandoffStatus(event.lastAssistantText)
          : null;
      const preservesReportEvidence =
        record.stage === "wave_exec" ||
        record.stage === "fixer" ||
        record.stage === "recovery_architect";
      const boundedSummary =
        draftText !== null && draftText !== ""
          ? record.stage === "research_fanout"
            ? boundResearchReport(draftText, RESEARCH_REPORT_STORED_CHARS)
            : draftText
          : preservesReportEvidence
            ? evidencePreservingReportSummary(event.lastAssistantText ?? "", verdict.summary)
            : verdict.summary;
      return {
        ...record,
        status: "completed" as const,
        verdict: verdict.status,
        mergeLane: verdict.mergeLane,
        summary: boundedSummary,
        blockers: verdict.blockers,
        waveTasks: verdict.waveTasks,
        ownerStop: ownerStopOfVerdict(verdict),
        error: null,
      };
    }
    return {
      ...record,
      status: event.type === "thread.archived" ? "archived" as const : "failed" as const,
      error: event.type === "thread.failed"
        ? event.error
        : event.type === "thread.archived"
          ? "thread archived while running"
          : event.error ?? "infrastructure interruption: " + event.kind,
    };
  });
}

export function makeSpawnAction(
  stage: HandoffStage,
  pipeline: HandoffPipelineRecord,
  plans: Array<Omit<HandoffSpawnThreadPlan, "threadKey" | "prompt"> & {
    promptContext?: HandoffPromptContext;
    threadKey?: string;
  }>,
): HandoffPlannerAction {
  return {
    type: "spawn_threads",
    stage,
    threads: plans.map(plan => ({
      ...plan,
      threadKey: plan.threadKey ?? stableHandoffThreadKey(pipeline.pipelineId, plan.stageKey),
      prompt: buildStagePrompt(stage, pipeline, { ...plan.promptContext, role: plan.role }),
      promptPipeline: pipeline,
    })),
  };
}

export function spawnSingletonActions(
  pipeline: HandoffPipelineRecord,
  stage: HandoffStage,
  role: HandoffSpawnThreadPlan["role"],
  modelRole: string,
  round = 0,
  promptContext: HandoffPromptContext = {},
): HandoffPlannerAction[] {
  const stageKey = singletonStageKey(stage, round);
  const titleSuffix =
    (stage === "spec_architect" || stage === "plan_critic") && round > 0
      ? stage + " (rev " + String(round) + ")"
      : stage;
  return [makeSpawnAction(stage, pipeline, [{
    stageKey,
    role,
    modelRole,
    title: pipeline.title + " — " + titleSuffix,
    waveIndex: null,
    nodeId: null,
    promptContext,
  }])];
}

export function notifyAction(
  pipeline: HandoffPipelineRecord,
  level: "info" | "warn" | "error",
  title: string,
  body: string,
): Extract<HandoffPlannerAction, { type: "notify_parent" }> {
  return {
    type: "notify_parent",
    level,
    title,
    body: "Run " + pipeline.runId + " — " + body,
  };
}

export function failPipelineActions(
  pipeline: HandoffPipelineRecord,
  error: string,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "failed",
      status: "failed",
      error,
    },
    notifyAction(pipeline, "error", "Autonomous handoff failed", error),
  ];
}

export function completePipelineActions(
  pipeline: HandoffPipelineRecord,
  summary: string,
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      stage: "done",
      status: "completed",
      error: null,
    },
    notifyAction(
      pipeline, "info", "Autonomous handoff completed",
      ((pipeline.setAside ?? []).length === 0 ? "" : "Without " + idsOfSetAside(pipeline).join(", ") + ", which left the run. ") + summary,
    ),
  ];
}

export function humanStopActions(
  pipeline: HandoffPipelineRecord,
  reason: Exclude<HandoffHumanStopReason, "none">,
  ownerNeed: string | null,
  title: string,
  body: string,
  level: "warn" | "error" = "warn",
): HandoffPlannerAction[] {
  return [
    {
      type: "mark_status",
      status: "awaiting_human",
      humanStopReason: reason,
      infrastructureWaits: {},
      ownerNeed,
      error: null,
    },
    { ...notifyAction(pipeline, level, title, body), ...(ownerNeed === null ? {} : { whole: true as const }) },
  ];
}

export function recordFailureReason(record: HandoffStageThreadRecord): string {
  return record.error ?? record.summary ?? "stage thread ended without a passing handoff verdict";
}
