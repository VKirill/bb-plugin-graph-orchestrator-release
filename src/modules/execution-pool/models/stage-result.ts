import { handoffStageSchema, type HandoffPipelineRecord, type HandoffStage } from "@/src/contracts/handoff-schemas";
import { STAGE_RESULT_TOOL_NAME, WHOLE_CHANGE, stageResultInputSchema, type StageResult } from "@/src/contracts/stage-result-schemas";
import { z } from "zod";
import { CHOOSING_STAGES } from "./handoff-prompts";
import { planProblems, validateHandoffWaveTaskGraph, type StructuredHandoffVerdict } from "./handoff-state-machine";

/** After this many refusals a plan that is only too large goes through: a slow run is better than none. */
const MAX_SIZE_REFUSALS = 2;

/** The next stage reads the last message of these agents, not only their form. */
const REPORT_STAGES: ReadonlySet<HandoffStage> = new Set([
  "research_fanout", "wave_exec", "fixer", "recovery_architect",
]);

/** The last message of these agents is the text of the post itself, word for word. */
const DRAFT_STAGES: ReadonlySet<HandoffStage> = new Set(["content_draft", "content_revise"]);

/** Every stage sees only the fields it may fill in. */
export function stageResultParameters(stage: HandoffStage): Record<string, unknown> {
  const { lane, waveTasks, why, decisionRecord, openTasks, ...common } = stageResultInputSchema.shape;
  const shape = z.strictObject({
    ...common,
    ...(stage === "merge_judge" ? { lane: lane.unwrap() } : {}),
    ...(stage === "spec_architect" ? { waveTasks } : {}),
    ...(CHOOSING_STAGES.has(stage) ? { why } : {}),
    ...(stage === "review_fanout" ? { openTasks, decisionRecord } : {}),
  });
  return z.toJSONSchema(shape, { io: "input" }) as Record<string, unknown>;
}

/**
 * The tools of a chat that belongs to a run, null for any other chat. The chat's own notes may be
 * changed by its agent, so the stored stage counts first and a chat of a run never falls back to more tools.
 */
export function stageToolsFor(
  storedStage: HandoffStage | null,
  metadata: Readonly<Record<string, unknown>>,
): Array<{ name: string; parameters: Record<string, unknown> }> | null {
  const noted = handoffStageSchema.safeParse(metadata["stage"]);
  const stage = storedStage ?? (noted.success ? noted.data : null);
  return stage === null ? null : [{ name: STAGE_RESULT_TOOL_NAME, parameters: stageResultParameters(stage) }];
}

/** What is missing or misshapen in a form, in words its agent can act on. */
export function stageResultShapeProblems(error: z.ZodError): string[] {
  return error.issues.slice(0, 20).map(issue => (issue.path.length === 0 ? "the form" : issue.path.join(".")) + ": " + issue.message);
}

/** What contradicts itself in a form. The agent still works, so it can put it right at once. */
export function stageResultProblems(
  stage: HandoffStage,
  result: StageResult,
  pipeline: HandoffPipelineRecord,
  refusals: number,
): string[] {
  const problems: string[] = [];
  const stopsForOwner = result.stopReason === "owner_input" || result.stopReason === "no_go";
  if (result.status === "pass" && result.blockers.length > 0) {
    problems.push("status is pass, but blockers are listed: choose fail when they hold the run, otherwise move them into your text");
  }
  if (result.status !== "pass" && result.blockers.length === 0) {
    problems.push(`status is ${result.status}, but blockers is empty: name what holds the run, one entry per problem with file:line`);
  }
  if (stopsForOwner && (result.ownerNeed ?? "") === "") {
    problems.push(`stopReason is ${result.stopReason ?? ""}, but ownerNeed is missing: name in one sentence what the owner has to supply or decide`);
  }
  if (stopsForOwner && result.status === "pass") {
    problems.push(`stopReason is ${result.stopReason ?? ""}, but status is pass: a run that waits for the owner is blocked`);
  }
  if (stage === "review_fanout" && result.status !== "pass" && pipeline.waveTasks.length > 1) {
    const ids = pipeline.waveTasks.map(task => task.nodeId);
    const named = result.openTasks ?? [];
    const unknown = named.filter(name => name !== WHOLE_CHANGE && !ids.includes(name));
    if (named.length === 0) {
      problems.push(`openTasks is missing: name every task one of your blockers belongs to (${ids.join(", ")}), or ${WHOLE_CHANGE} when one belongs to no single task`);
    } else if (unknown.length > 0) {
      problems.push(`openTasks names ${unknown.join(", ")}, but the tasks are ${ids.join(", ")}; ${WHOLE_CHANGE} stands for a blocker that belongs to no single task`);
    }
  }
  if (stage === "merge_judge") {
    if (result.lane === undefined) {
      problems.push("lane is missing: green, yellow or red");
    } else if ((result.lane === "green") !== (result.status === "pass")) {
      problems.push(`lane ${result.lane} does not fit status ${result.status}: green goes with pass, yellow and red go with fail or blocked`);
    }
  }
  if (stage === "spec_architect" && result.status === "pass") {
    const tasks = result.waveTasks ?? [];
    if (tasks.length === 0) {
      problems.push("waveTasks is empty: hand in the whole plan, unchanged tasks included");
    } else {
      problems.push(...(refusals < MAX_SIZE_REFUSALS ? planProblems(pipeline, tasks) : validateHandoffWaveTaskGraph(tasks)));
    }
  }
  return problems;
}

export function verdictOfStageResult(stage: HandoffStage, result: StageResult): StructuredHandoffVerdict {
  return {
    status: result.status,
    blockers: [...new Set(result.blockers)],
    summary: result.summary,
    waveTasks: stage === "spec_architect" ? result.waveTasks ?? [] : [],
    mergeLane: stage === "merge_judge" ? result.lane ?? null : null,
    // The form has a field for it, so silence means that nothing waits for the owner.
    stopReason: result.stopReason ?? "none",
    ownerNeed: (result.ownerNeed ?? "") === "" ? null : result.ownerNeed!,
  };
}

/** What the agent reads after a form that was taken. */
export function stageResultAccepted(stage: HandoffStage): string {
  if (DRAFT_STAGES.has(stage)) {
    return "Accepted. Now write your last message: the complete text of the post and nothing else. It is taken over word for word.";
  }
  return REPORT_STAGES.has(stage)
    ? "Accepted. Now write your last message with the full report: the next stage reads only that message."
    : "Accepted. End with one short sentence.";
}
