import { handoffStageSchema, type HandoffPipelineRecord, type HandoffStage } from "@/src/contracts/handoff-schemas";
import {
  STAGE_RESULT_TOOL_NAME,
  WHOLE_CHANGE,
  stageResultInputSchema,
  type FindingEffect,
  type ReviewFinding,
  type StageResult,
} from "@/src/contracts/stage-result-schemas";
import { z } from "zod";
import { CHOOSING_STAGES, REPAIRING_STAGES } from "./stage-instructions";
import { planProblems, validateHandoffWaveTaskGraph, type StructuredHandoffVerdict } from "./handoff-state-machine";

/** After this many refusals a plan that is only too large goes through: a slow run is better than none. */
const MAX_SIZE_REFUSALS = 2;

/** The next stage reads the last message of these agents, not only their form. */
const REPORT_STAGES: ReadonlySet<HandoffStage> = new Set([
  "research_fanout", "wave_exec", "fixer", "recovery_architect",
]);

/** The last message of these agents is the text of the post itself, word for word. */
const DRAFT_STAGES: ReadonlySet<HandoffStage> = new Set(["content_draft", "content_revise"]);

/** These are written down for later. A repair round for each of them would never end: there is always a rarer input. */
const EFFECTS_THAT_HOLD_NOTHING: ReadonlySet<FindingEffect> = new Set(["rare_case", "outside_change"]);

export function holdsTheRun(effect: FindingEffect): boolean {
  return !EFFECTS_THAT_HOLD_NOTHING.has(effect);
}

function textOfFinding({ number, problem, scenario }: ReviewFinding): string {
  return (number === undefined ? "" : number + " ") + problem + " — " + scenario;
}

function findingsOf(result: StageResult, holding: boolean): ReviewFinding[] {
  return (result.findings ?? []).filter(finding => holdsTheRun(finding.effect) === holding);
}

/** What a reviewer wrote down that holds nothing. The fixer may take it along, the passport of the run keeps it. */
export function notedFindings(result: StageResult): string[] {
  return [...new Set(findingsOf(result, false).map(({ number: _number, ...finding }) => textOfFinding(finding)))];
}

/** The numbers of findings that held the run before and hold nothing now. */
export function numbersOfNoted(result: StageResult): string[] {
  return findingsOf(result, false).flatMap(({ number }) => (number === undefined ? [] : [number]));
}

/** The tasks of every finding that holds the run, by the text under which the finding is stored. */
export function tasksByFinding(result: StageResult): Map<string, string[]> {
  // Forms from before v1.15 name the tasks once for all their blockers.
  if (result.findings === undefined && (result.openTasks ?? []).length > 0) {
    return new Map(result.blockers.map(blocker => [blocker, [...result.openTasks!]]));
  }
  const tasks = new Map<string, string[]>();
  for (const finding of findingsOf(result, true)) {
    const text = textOfFinding(finding);
    tasks.set(text, [...(tasks.get(text) ?? []), finding.task ?? WHOLE_CHANGE]);
  }
  return tasks;
}

/** Every stage sees only the fields it may fill in. */
export function stageResultParameters(stage: HandoffStage): Record<string, unknown> {
  const { lane, waveTasks, why, prevention, decisionRecord, openTasks: _openTasks, findings, blockers, status, summary, ...common } = stageResultInputSchema.shape;
  const isReview = stage === "review_fanout";
  const shape = z.strictObject({
    status: isReview
      ? status.describe("pass: you found nothing. fail: you hand in findings; the program decides from their effect what holds the run. blocked: you could not do the review")
      : status,
    summary,
    ...(isReview ? { findings: findings.unwrap() } : { blockers }),
    ...common,
    ...(stage === "merge_judge" ? { lane: lane.unwrap() } : {}),
    ...(stage === "spec_architect" ? { waveTasks } : {}),
    ...(CHOOSING_STAGES.has(stage) ? { why } : {}),
    ...(REPAIRING_STAGES.has(stage) ? { prevention } : {}),
    ...(isReview ? { decisionRecord } : {}),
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

function stopsForTheOwner(result: StageResult): boolean {
  return result.stopReason === "owner_input" || result.stopReason === "no_go";
}

function findingProblems(findings: readonly ReviewFinding[], result: StageResult, pipeline: HandoffPipelineRecord): string[] {
  const problems: string[] = [];
  if (result.blockers.length > 0) {
    problems.push("blockers is not a field of a review: hand in every problem as an entry of findings");
  }
  if (result.status === "fail" && findings.length === 0) {
    problems.push("status is fail, but findings is empty: hand in what you found, or choose pass");
  }
  const ids = pipeline.waveTasks.map(task => task.nodeId);
  if (ids.length > 1) {
    const allowed = `${ids.join(", ")}, or ${WHOLE_CHANGE} when it belongs to no single task`;
    findings.forEach(({ task }, index) => {
      if (task === undefined) problems.push(`findings.${String(index)}.task is missing: name the task it belongs to (${allowed})`);
      else if (task !== WHOLE_CHANGE && !ids.includes(task)) problems.push(`findings.${String(index)}.task is ${task}, but the tasks are ${allowed}`);
    });
  }
  return problems;
}

/** What contradicts itself in a form. The agent still works, so it can put it right at once. */
export function stageResultProblems(
  stage: HandoffStage,
  result: StageResult,
  pipeline: HandoffPipelineRecord,
  refusals: number,
): string[] {
  const problems: string[] = [];
  const stopsForOwner = stopsForTheOwner(result);
  if (stage === "review_fanout" && result.findings !== undefined) {
    problems.push(...findingProblems(result.findings, result, pipeline));
  } else if (result.status === "pass" && result.blockers.length > 0) {
    problems.push("status is pass, but blockers are listed: choose fail when they hold the run, otherwise move them into your text");
  }
  if (result.findings === undefined && result.status !== "pass" && result.blockers.length === 0) {
    problems.push(`status is ${result.status}, but ${stage === "review_fanout" ? "findings" : "blockers"} is empty: name what holds the run, one entry per problem with file:line`);
  }
  if (stopsForOwner && (result.ownerNeed ?? "") === "") {
    problems.push(`stopReason is ${result.stopReason ?? ""}, but ownerNeed is missing: name in one sentence what the owner has to supply or decide`);
  }
  if (stopsForOwner && result.status === "pass") {
    problems.push(`stopReason is ${result.stopReason ?? ""}, but status is pass: a run that waits for the owner is blocked`);
  }
  if (REPAIRING_STAGES.has(stage) && result.status === "pass") {
    if (result.prevention === undefined) {
      problems.push("prevention is missing: name the earliest stage that keeps this type of mistake from coming back (structure, check or rule) and how it does");
    } else if (result.prevention.stage !== "structure" && (result.prevention.whyNotEarlier ?? "") === "") {
      problems.push(`prevention.stage is ${result.prevention.stage}, but whyNotEarlier is missing: say why no earlier stage works here`);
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

/** A review holds the run by the effect of its findings, whatever its status says. */
function answerOf(stage: HandoffStage, result: StageResult): Pick<StructuredHandoffVerdict, "status" | "blockers"> {
  if (stage !== "review_fanout" || result.findings === undefined) {
    return { status: result.status, blockers: [...new Set(result.blockers)] };
  }
  const holding = [...tasksByFinding(result).keys()];
  if (result.status === "blocked" || stopsForTheOwner(result)) {
    return { status: "blocked", blockers: holding.length > 0 ? holding : [result.summary] };
  }
  return { status: holding.length > 0 ? "fail" : "pass", blockers: holding };
}

export function verdictOfStageResult(stage: HandoffStage, result: StageResult): StructuredHandoffVerdict {
  return {
    ...answerOf(stage, result),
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
